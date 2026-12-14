-- Multiplayer reliability fixes
--   * publish all match tables to Supabase Realtime
--   * make join/start/finish/abandon safe to call from either client
--   * compute the winner from submitted words (not the never-updated score column)
--   * add atomic quick-play matchmaking
--   * validate basic word paths server-side

-- ---------------------------------------------------------------------------
-- 1. Realtime publication
-- ---------------------------------------------------------------------------

do $$
begin
  -- The publication only exists on Supabase. Keep the migration usable on a
  -- plain Postgres instance (e.g. local integration tests) without it.
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'matches'
    ) then
      execute 'alter publication supabase_realtime add table public.matches';
    end if;

    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'match_players'
    ) then
      execute 'alter publication supabase_realtime add table public.match_players';
    end if;

    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'match_words'
    ) then
      execute 'alter publication supabase_realtime add table public.match_words';
    end if;
  end if;
end $$;

-- DELETE payloads need the full old row so clients can filter by match_id/user_id.
alter table public.matches replica identity full;
alter table public.match_players replica identity full;
alter table public.match_words replica identity full;

-- Guard duplicate submissions from double-clicks / retries.
delete from public.match_words a
using public.match_words b
where a.ctid < b.ctid
  and a.match_id = b.match_id
  and a.user_id = b.user_id
  and lower(a.word) = lower(b.word);

create unique index if not exists idx_match_words_unique_player_word
  on public.match_words (match_id, user_id, lower(word));

-- ---------------------------------------------------------------------------
-- 2. create_match: validate the board/time and normalize letters
-- ---------------------------------------------------------------------------

create or replace function public.create_match(
  p_board_type int,
  p_board_letters text,
  p_game_time int,
  p_mode text default 'casual',
  p_is_public boolean default true
)
returns uuid language plpgsql security definer as $$
declare
  v_match_id uuid;
  v_creator_id uuid := auth.uid();
  v_creator_elo int;
  v_board_letters text := lower(trim(coalesce(p_board_letters, '')));
begin
  if v_creator_id is null then
    raise exception 'Not authenticated';
  end if;

  if p_board_type not in (16, 20, 21, 25) then
    raise exception 'Unsupported board type';
  end if;
  if length(v_board_letters) <> p_board_type or v_board_letters !~ '^[a-z]+$' then
    raise exception 'Board letters must match the board type';
  end if;
  if p_game_time is null or p_game_time < 10 or p_game_time > 600 then
    raise exception 'Game time must be between 10 and 600 seconds';
  end if;

  if p_mode = 'ranked' then
    select coalesce(elo, 1000) into v_creator_elo
    from public.profiles where id = v_creator_id;
  end if;

  insert into public.matches (board_type, board_letters, game_time, mode, creator_id, creator_elo, is_public)
  values (p_board_type, v_board_letters, p_game_time, p_mode, v_creator_id, v_creator_elo, p_is_public)
  returning id into v_match_id;

  insert into public.match_players (match_id, user_id, slot)
  values (v_match_id, v_creator_id, 0);

  return v_match_id;
end $$;

-- ---------------------------------------------------------------------------
-- 3. join_match: lock the row, allow re-entry, resolve codes case-insensitively
-- ---------------------------------------------------------------------------

create or replace function public.join_match(
  p_match_id uuid default null,
  p_invite_code text default null
)
returns uuid language plpgsql security definer as $$
declare
  v_match_id uuid := p_match_id;
  v_user_id uuid := auth.uid();
  v_match public.matches%rowtype;
  v_opponent_elo int;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  if v_match_id is null and p_invite_code is not null then
    select id into v_match_id
    from public.matches
    where invite_code = upper(trim(p_invite_code));
    if v_match_id is null then
      raise exception 'Invalid invite code';
    end if;
  end if;

  if v_match_id is null then
    raise exception 'Match ID or invite code required';
  end if;

  select * into v_match from public.matches where id = v_match_id for update;
  if not found then
    raise exception 'Match not found';
  end if;

  -- Rejoining a match already containing this user is always safe, including
  -- after the match has started (used to recover from a page refresh).
  if exists (
    select 1 from public.match_players
    where match_id = v_match_id and user_id = v_user_id
  ) then
    return v_match_id;
  end if;

  if v_match.status not in ('waiting', 'ready') then
    raise exception 'Match is no longer joinable';
  end if;

  if exists (
    select 1 from public.match_players
    where match_id = v_match_id and slot = 1
  ) then
    raise exception 'Match is full';
  end if;

  if v_match.mode = 'ranked' then
    select coalesce(elo, 1000) into v_opponent_elo
    from public.profiles where id = v_user_id;
    update public.matches set opponent_elo = v_opponent_elo where id = v_match_id;
  end if;

  insert into public.match_players (match_id, user_id, slot)
  values (v_match_id, v_user_id, 1);

  update public.matches
  set status = 'ready'
  where id = v_match_id and status = 'waiting';

  return v_match_id;
end $$;

-- ---------------------------------------------------------------------------
-- 4. ready + start
-- ---------------------------------------------------------------------------

create or replace function public.set_match_ready(p_match_id uuid, p_ready boolean)
returns void language plpgsql security definer as $$
declare
  v_user_id uuid := auth.uid();
  v_ready_count int;
  v_match public.matches%rowtype;
begin
  if v_user_id is null then raise exception 'Not authenticated'; end if;

  -- Serialize ready toggles. Without the row lock two players pressing Ready
  -- at the same time can each count only themselves and never start the match.
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then raise exception 'Match not found'; end if;
  if v_match.status not in ('waiting', 'ready') then
    raise exception 'Match is not accepting ready checks';
  end if;

  if not exists (
    select 1 from public.match_players
    where match_id = p_match_id and user_id = v_user_id
  ) then
    raise exception 'Not a participant';
  end if;

  update public.match_players
  set is_ready = p_ready
  where match_id = p_match_id and user_id = v_user_id;

  if p_ready then
    select count(*) into v_ready_count
    from public.match_players
    where match_id = p_match_id and is_ready = true;

    if v_ready_count = 2 then
      update public.matches
      set status = 'countdown', started_at = now()
      where id = p_match_id and status in ('waiting', 'ready');
    end if;
  end if;
end $$;

create or replace function public.start_match(p_match_id uuid)
returns void language plpgsql security definer as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'Not authenticated'; end if;

  update public.matches
  set status = 'playing', started_at = now()
  where id = p_match_id
    and status = 'countdown'
    and (
      creator_id = v_user_id
      or exists (
        select 1 from public.match_players
        where match_id = p_match_id and user_id = v_user_id
      )
    );
end $$;

-- ---------------------------------------------------------------------------
-- 5. submit_match_word: validate path shape/letters and expire late submits
-- ---------------------------------------------------------------------------

create or replace function public.submit_match_word(
  p_match_id uuid,
  p_word text,
  p_pos int[]
)
returns jsonb language plpgsql security definer as $$
declare
  v_user_id uuid := auth.uid();
  v_match public.matches%rowtype;
  v_player public.match_players%rowtype;
  v_word_lower text := lower(trim(p_word));
  v_score int;
  v_already_found boolean;
begin
  if v_user_id is null then raise exception 'Not authenticated'; end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then raise exception 'Match not found'; end if;
  if v_match.status <> 'playing' then raise exception 'Match not in playing state'; end if;

  if v_match.started_at is not null
     and now() > v_match.started_at + make_interval(secs => v_match.game_time) + interval '3 seconds' then
    raise exception 'Time expired';
  end if;

  select * into v_player from public.match_players
  where match_id = p_match_id and user_id = v_user_id;
  if not found then raise exception 'Not a participant'; end if;

  if v_word_lower is null or v_word_lower !~ '^[a-z]{3,10}$' then
    return jsonb_build_object('ok', false, 'error', 'Invalid word');
  end if;

  if p_pos is null
     or array_length(p_pos, 1) is distinct from length(v_word_lower)
     or (select count(distinct x) from unnest(p_pos) x) <> length(v_word_lower) then
    return jsonb_build_object('ok', false, 'error', 'Invalid path');
  end if;

  if exists (
    select 1
    from unnest(p_pos) with ordinality as t(pos, ord)
    where t.pos < 0
       or t.pos >= v_match.board_type
       or lower(substr(v_match.board_letters, t.pos + 1, 1)) <> substr(v_word_lower, t.ord::int, 1)
  ) then
    return jsonb_build_object('ok', false, 'error', 'Path does not match board');
  end if;

  select exists(
    select 1 from public.match_words
    where match_id = p_match_id and user_id = v_user_id and lower(word) = v_word_lower
  ) into v_already_found;
  if v_already_found then
    return jsonb_build_object('ok', false, 'error', 'Already found');
  end if;

  v_score := case
    when length(v_word_lower) = 3 then 100
    when length(v_word_lower) = 4 then 400
    when length(v_word_lower) = 5 then 800
    when length(v_word_lower) = 6 then 1400
    when length(v_word_lower) = 7 then 1800
    when length(v_word_lower) = 8 then 2200
    when length(v_word_lower) = 9 then 2600
    when length(v_word_lower) = 10 then 3000
    else 0
  end;

  begin
    insert into public.match_words (match_id, user_id, word, score, pos)
    values (p_match_id, v_user_id, upper(v_word_lower), v_score, p_pos);
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'error', 'Already found');
  end;

  update public.match_players
  set live_score = live_score + v_score,
      live_words_count = live_words_count + 1,
      last_submission_at = now()
  where match_id = p_match_id and user_id = v_user_id;

  return jsonb_build_object('ok', true, 'score', v_score, 'word', upper(v_word_lower));
end $$;

-- ---------------------------------------------------------------------------
-- 6. finish_match: recompute scores first, then decide the winner
-- ---------------------------------------------------------------------------

create or replace function public.finish_match(p_match_id uuid)
returns jsonb language plpgsql security definer as $$
declare
  v_user_id uuid := auth.uid();
  v_match public.matches%rowtype;
  v_p1 public.match_players%rowtype;
  v_p2 public.match_players%rowtype;
  v_winner_id uuid;
  v_result jsonb;
begin
  if v_user_id is null then raise exception 'Not authenticated'; end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then raise exception 'Match not found'; end if;

  if not (
    v_match.creator_id = v_user_id
    or exists (
      select 1 from public.match_players
      where match_id = p_match_id and user_id = v_user_id
    )
  ) then
    raise exception 'Not a participant';
  end if;

  -- If another client (or abandon_match) already finalized the match, return
  -- the stored result instead of recomputing and overwriting the winner.
  if v_match.status = 'finished' then
    select jsonb_build_object(
      'match_id', p_match_id,
      'winner_id', v_match.winner_id,
      'players', (
        select jsonb_agg(jsonb_build_object(
          'user_id', user_id,
          'slot', slot,
          'score', score,
          'words_found', words_found,
          'words_list', words_list
        ) order by slot)
        from public.match_players where match_id = p_match_id
      )
    ) into v_result;

    return v_result;
  end if;

  if v_match.status not in ('playing', 'countdown') then
    raise exception 'Match is not in progress';
  end if;

  -- Final player summaries come from submitted words. This runs again on
  -- repeat calls so finishing is idempotent.
  update public.match_players mp
  set score = coalesce((
        select sum(score) from public.match_words
        where match_id = p_match_id and user_id = mp.user_id
      ), 0),
      words_found = (
        select count(*) from public.match_words
        where match_id = p_match_id and user_id = mp.user_id
      ),
      words_list = coalesce((
        select jsonb_agg(
          jsonb_build_object('word', word, 'score', score, 'pos', pos, 'found_at', found_at)
          order by found_at, id
        )
        from public.match_words
        where match_id = p_match_id and user_id = mp.user_id
      ), '[]'::jsonb)
  where mp.match_id = p_match_id;

  select * into v_p1 from public.match_players
  where match_id = p_match_id and slot = 0;
  select * into v_p2 from public.match_players
  where match_id = p_match_id and slot = 1;

  if v_p1.id is null then
    raise exception 'Match has no players';
  end if;

  if v_p2.id is null then
    v_winner_id := v_p1.user_id;
  elsif v_p1.score > v_p2.score then
    v_winner_id := v_p1.user_id;
  elsif v_p2.score > v_p1.score then
    v_winner_id := v_p2.user_id;
  else
    v_winner_id := null; -- tie
  end if;

  update public.matches
  set status = 'finished',
      finished_at = coalesce(finished_at, now()),
      winner_id = v_winner_id
  where id = p_match_id;

  update public.match_words mw1
  set is_shared = true
  where mw1.match_id = p_match_id
    and exists (
      select 1 from public.match_words mw2
      where mw2.match_id = mw1.match_id
        and mw2.user_id <> mw1.user_id
        and lower(mw2.word) = lower(mw1.word)
    );

  select jsonb_build_object(
    'match_id', p_match_id,
    'winner_id', v_winner_id,
    'players', (
      select jsonb_agg(jsonb_build_object(
        'user_id', user_id,
        'slot', slot,
        'score', score,
        'words_found', words_found,
        'words_list', words_list
      ) order by slot)
      from public.match_players where match_id = p_match_id
    )
  ) into v_result;

  return v_result;
end $$;

-- ---------------------------------------------------------------------------
-- 7. abandon_match: verify the caller and finalize score/forfeit correctly
-- ---------------------------------------------------------------------------

create or replace function public.abandon_match(p_match_id uuid)
returns void language plpgsql security definer as $$
declare
  v_user_id uuid := auth.uid();
  v_match public.matches%rowtype;
  v_other_player uuid;
begin
  if v_user_id is null then raise exception 'Not authenticated'; end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then raise exception 'Match not found'; end if;

  if not (
    v_match.creator_id = v_user_id
    or exists (
      select 1 from public.match_players
      where match_id = p_match_id and user_id = v_user_id
    )
  ) then
    raise exception 'Not a participant';
  end if;

  if v_match.status in ('finished', 'cancelled', 'abandoned') then
    return;
  end if;

  update public.match_players
  set disconnected_at = now()
  where match_id = p_match_id and user_id = v_user_id;

  select user_id into v_other_player
  from public.match_players
  where match_id = p_match_id and user_id <> v_user_id
  limit 1;

  if v_match.status in ('waiting', 'ready', 'countdown') then
    update public.matches set status = 'cancelled' where id = p_match_id;
    return;
  end if;

  -- During a game the other player wins by forfeit, but both final scores are
  -- still useful on the results screen.
  update public.match_players mp
  set score = coalesce((
        select sum(score) from public.match_words
        where match_id = p_match_id and user_id = mp.user_id
      ), 0),
      words_found = (
        select count(*) from public.match_words
        where match_id = p_match_id and user_id = mp.user_id
      ),
      words_list = coalesce((
        select jsonb_agg(
          jsonb_build_object('word', word, 'score', score, 'pos', pos, 'found_at', found_at)
          order by found_at, id
        )
        from public.match_words
        where match_id = p_match_id and user_id = mp.user_id
      ), '[]'::jsonb)
  where mp.match_id = p_match_id;

  update public.matches
  set status = 'finished', finished_at = now(), winner_id = v_other_player
  where id = p_match_id;
end $$;

-- ---------------------------------------------------------------------------
-- 8. Atomic quick-play matchmaking
-- ---------------------------------------------------------------------------

create or replace function public.find_or_create_match(
  p_board_type int,
  p_board_letters text,
  p_game_time int
)
returns uuid language plpgsql security definer as $$
declare
  v_user_id uuid := auth.uid();
  v_match_id uuid;
  v_board_letters text := lower(trim(coalesce(p_board_letters, '')));
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  if p_board_type not in (16, 20, 21, 25) then
    raise exception 'Unsupported board type';
  end if;
  if length(v_board_letters) <> p_board_type or v_board_letters !~ '^[a-z]+$' then
    raise exception 'Board letters must match the board type';
  end if;
  if p_game_time is null or p_game_time < 10 or p_game_time > 600 then
    raise exception 'Game time must be between 10 and 600 seconds';
  end if;

  -- Serialize all quick-play matchmaking. A single queue lets players join a
  -- waiting match regardless of the board/time this client happened to roll.
  -- READ COMMITTED statements see the previous transaction's insert after the
  -- lock is released.
  perform pg_advisory_xact_lock(hashtext('wordhunt:quick')::bigint);

  -- If this player already has an open casual match, send them back to it
  -- instead of leaving it orphaned and creating/joining a second one.
  select m.id into v_match_id
  from public.match_players mp
  join public.matches m on m.id = mp.match_id
  where mp.user_id = v_user_id
    and m.mode = 'casual'
    and m.status in ('waiting', 'ready')
    and m.created_at > now() - interval '15 minutes'
  order by m.created_at desc
  limit 1;

  if v_match_id is not null then
    return v_match_id;
  end if;

  select m.id into v_match_id
  from public.matches m
  where m.status = 'waiting'
    and m.mode = 'casual'
    and m.is_public = true
    and m.invite_code is null
    and m.creator_id <> v_user_id
    and m.created_at > now() - interval '15 minutes'
    and exists (
      select 1 from public.match_players mp
      where mp.match_id = m.id and mp.slot = 0
    )
    and not exists (
      select 1 from public.match_players mp
      where mp.match_id = m.id and mp.slot = 1
    )
  order by m.created_at asc
  limit 1
  for update of m;

  if v_match_id is not null then
    insert into public.match_players (match_id, user_id, slot)
    values (v_match_id, v_user_id, 1);

    update public.matches set status = 'ready' where id = v_match_id;
    return v_match_id;
  end if;

  insert into public.matches (board_type, board_letters, game_time, mode, creator_id, is_public)
  values (p_board_type, v_board_letters, p_game_time, 'casual', v_user_id, true)
  returning id into v_match_id;

  insert into public.match_players (match_id, user_id, slot)
  values (v_match_id, v_user_id, 0);

  return v_match_id;
end $$;

-- ---------------------------------------------------------------------------
-- 9. Grants
-- ---------------------------------------------------------------------------

grant execute on function public.create_match to authenticated;
grant execute on function public.join_match to authenticated;
grant execute on function public.set_match_ready to authenticated;
grant execute on function public.start_match to authenticated;
grant execute on function public.submit_match_word to authenticated;
grant execute on function public.finish_match to authenticated;
grant execute on function public.abandon_match to authenticated;
grant execute on function public.find_or_create_match to authenticated;

-- ---------------------------------------------------------------------------
-- 10. Non-recursive RLS policies
-- ---------------------------------------------------------------------------
-- The originals referenced each other's tables from inside policies, which
-- makes Postgres raise "infinite recursion detected in policy" as soon as a
-- participant reads a match. Route the cross-table checks through SECURITY
-- DEFINER helpers so the policy expressions never recurse.

create or replace function public.is_match_participant(p_match_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.match_players
    where match_id = p_match_id and user_id = auth.uid()
  );
$$;

create or replace function public.is_match_creator(p_match_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.matches
    where id = p_match_id and creator_id = auth.uid()
  );
$$;

grant execute on function public.is_match_participant(uuid) to authenticated;
grant execute on function public.is_match_creator(uuid) to authenticated;

drop policy if exists "matches_read_creator_or_player" on public.matches;
create policy "matches_read_creator_or_player" on public.matches
  for select using (
    auth.uid() = creator_id
    or public.is_match_participant(id)
    or (status = 'finished' and is_public = true)
  );

drop policy if exists "matches_update_participants" on public.matches;
create policy "matches_update_participants" on public.matches
  for update using (
    auth.uid() = creator_id
    or public.is_match_participant(id)
  );

drop policy if exists "match_players_read_participants" on public.match_players;
create policy "match_players_read_participants" on public.match_players
  for select using (
    auth.uid() = user_id
    or public.is_match_creator(match_id)
    or public.is_match_participant(match_id)
  );

drop policy if exists "match_words_read_participants" on public.match_words;
create policy "match_words_read_participants" on public.match_words
  for select using (
    auth.uid() = user_id
    or public.is_match_creator(match_id)
    or public.is_match_participant(match_id)
  );

-- Words are normally inserted by submit_match_word (SECURITY DEFINER), but
-- keep direct inserts scoped to the player's own match if they are used.
drop policy if exists "match_words_insert_own" on public.match_words;
create policy "match_words_insert_own" on public.match_words
  for insert with check (
    auth.uid() = user_id
    and public.is_match_participant(match_id)
  );
