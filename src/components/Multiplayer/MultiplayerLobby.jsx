import { useState, useEffect, useRef } from 'react'
import {
  IoPersonAdd, IoClose, IoTimer, IoGameController, IoArrowBack, IoLockClosed,
  IoShare, IoCopy, IoCheckmarkCircle, IoTrophy,
} from 'react-icons/io5'
import {
  fetchMatch, subscribeToMatch, createMatch, joinMatch, setMatchReady, startMatch,
  abandonMatch, findQuickMatch, createFriendInvite, getBoardLabel, formatMatchTime,
} from '../../lib/multiplayer'
import { copyToClipboard } from '../../lib/share'
import { useAuth } from '../../context/AuthContext'
import './MultiplayerLobby.css'

const COUNTDOWN_MS = 3000

const MODE_LABELS = {
  quick: 'Quick Play',
  friend: 'Friend Match',
  casual: 'Casual Match',
  ranked: 'Ranked Match',
}

// Mirrors the server-side frequency weighting for casual match boards.
function generateRandomBoard(boardType) {
  const letters = 'abcdefghijklmnopqrstuvwxyz'
  const FREQ = [0.08167,0.01492,0.02782,0.04253,0.12702,0.02228,0.02015,0.06094,0.06966,0.00153,0.00772,0.04025,0.02406,0.06749,0.07507,0.01929,0.00095,0.05987,0.06327,0.09056,0.02758,0.00978,0.02360,0.00150,0.01974,0.00074]
  const cumulative = []
  let sum = 0
  for (const f of FREQ) { sum += f; cumulative.push(sum) }
  const total = cumulative[cumulative.length - 1]
  let board = ''
  for (let i = 0; i < boardType; i++) {
    const r = Math.random() * total
    const idx = cumulative.findIndex((w) => r <= w)
    board += letters[idx]
  }
  return board
}

const MultiplayerLobby = ({
  onBack,
  matchId: initialMatchId,
  inviteCode: initialInviteCode,
  boardType: initialBoardType,
  gameTime: initialGameTime,
  mode: initialMode = 'casual',
}) => {
  const { user } = useAuth()
  const myUserId = user?.id

  const [match, setMatch] = useState(null)
  const [players, setPlayers] = useState([])
  const [mySlot, setMySlot] = useState(null)
  const [status, setStatus] = useState('connecting')
  const [countdown, setCountdown] = useState(null)
  const [error, setError] = useState(null)
  const [actionError, setActionError] = useState(null)
  const [showInvite, setShowInvite] = useState(false)
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState(null)
  const [busyLabel, setBusyLabel] = useState('Connecting...')

  // StrictMode mounts effects twice in development. Reuse the in-flight
  // create/join promise so we do not create two matches.
  const initRef = useRef({ key: null, promise: null })
  const initKey = [
    initialMatchId,
    initialInviteCode,
    initialBoardType,
    initialGameTime,
    initialMode,
    myUserId,
  ].join('|')

  useEffect(() => {
    let mounted = true
    let countdownTimer = null
    let pollTimer = null
    let unsubscribe = null
    let navigated = false
    let terminalStatus = false
    let activeMatchId = null
    let latestStatus = 'connecting'

    const stopCountdown = () => {
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null }
      setCountdown(null)
    }

    const markTerminal = (status) => {
      if (!['finished', 'cancelled', 'abandoned'].includes(status)) return false
      terminalStatus = true
      stopCountdown()
      return true
    }

    const goToGame = (matchId) => {
      if (!mounted || navigated || terminalStatus) return
      navigated = true
      if (unsubscribe) { unsubscribe(); unsubscribe = null }
      stopCountdown()
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
      window.dispatchEvent(new CustomEvent('multiplayer:start', { detail: { matchId } }))
    }

    const beginCountdown = (startedAt, matchId) => {
      if (terminalStatus) return
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null }
      const start = new Date(startedAt).getTime()
      if (!Number.isFinite(start)) {
        startMatch(matchId)
          .catch((e) => console.warn('[multiplayer] startMatch failed:', e))
          .finally(() => goToGame(matchId))
        return
      }

      const tick = () => {
        if (!mounted || navigated || terminalStatus) return
        const remaining = Math.max(0, Math.ceil((COUNTDOWN_MS - (Date.now() - start)) / 1000))
        setCountdown(remaining)
        if (remaining > 0) return

        stopCountdown()

        // Either player may promote the countdown to "playing"; the RPC is
        // idempotent and the first call wins.
        startMatch(matchId)
          .catch((e) => {
            const message = e?.message || ''
            // Another client may have already started or cancelled the match.
            if (!/not in countdown|not in progress|not found|no longer/i.test(message)) {
              console.warn('[multiplayer] startMatch failed:', e)
            }
          })
          .finally(() => goToGame(matchId))
      }

      tick()
      if (!navigated) countdownTimer = setInterval(tick, 100)
    }

    const applyMatch = (data) => {
      if (!mounted) return
      latestStatus = data.status
      setMatch(data)
      setPlayers(data.match_players || [])
      const me = data.match_players?.find((p) => p.user_id === myUserId)
      setMySlot(me?.slot ?? null)
      setStatus(data.status)
      setBusyLabel(null)
      if (markTerminal(data.status)) return
      if (data.status === 'countdown') beginCountdown(data.started_at, data.id)
      if (data.status === 'playing') goToGame(data.id)
    }

    const subscribe = (matchId) => {
      unsubscribe = subscribeToMatch(matchId, {
        onMatchUpdate: (newMatch) => {
          if (!mounted) return
          latestStatus = newMatch.status
          setMatch((prev) => (prev ? { ...prev, ...newMatch } : newMatch))
          setStatus(newMatch.status)
          if (markTerminal(newMatch.status)) return
          if (newMatch.status === 'countdown') beginCountdown(newMatch.started_at, matchId)
          if (newMatch.status === 'playing') goToGame(matchId)
        },
        onPlayerUpdate: (player) => {
          setPlayers((prev) => prev.map((p) => (p.id === player.id ? { ...p, ...player } : p)))
          if (player.user_id === myUserId) setMySlot(player.slot)
        },
        onPlayerJoin: (player) => {
          setPlayers((prev) => (
            prev.some((p) => p.id === player.id) ? prev : [...prev, player]
          ))
          // Realtime payloads do not include joined profile rows.
          fetchMatch(matchId)
            .then((data) => { if (mounted) setPlayers(data.match_players || []) })
            .catch(() => {})
        },
        onPlayerLeave: (userId) => {
          setPlayers((prev) => prev.filter((p) => p.user_id !== userId))
        },
      })
    }

    const resolveMatch = async () => {
      let matchId = initialMatchId
      let inviteCode = initialInviteCode

      if (inviteCode) {
        return { matchId: await joinMatch({ inviteCode }), inviteCode, mode: 'friend' }
      }
      if (matchId) {
        return { matchId: await joinMatch({ matchId }), inviteCode: null, mode: initialMode }
      }
      if (initialMode === 'friend') {
        const created = await createFriendInvite({
          boardType: initialBoardType || 16,
          gameTime: initialGameTime || 90,
        })
        return { ...created, mode: 'friend' }
      }
      if (initialMode === 'quick') {
        return {
          matchId: await findQuickMatch({
            boardType: initialBoardType,
            gameTime: initialGameTime,
          }),
          inviteCode: null,
          mode: 'quick',
        }
      }

      const boardLetters = generateRandomBoard(initialBoardType || 16)
      return {
        matchId: await createMatch({
          boardType: initialBoardType || 16,
          boardLetters,
          gameTime: initialGameTime || 60,
          mode: 'casual',
        }),
        inviteCode: null,
        mode: 'casual',
      }
    }

    const init = async () => {
      if (initialInviteCode || initialMatchId) setBusyLabel('Joining match...')
      else if (initialMode === 'quick') setBusyLabel('Finding opponent...')
      else if (initialMode === 'friend') setBusyLabel('Creating invite...')
      else setBusyLabel('Creating match...')

      try {
        let promise = initRef.current.promise
        if (initRef.current.key !== initKey) {
          promise = resolveMatch()
          initRef.current = { key: initKey, promise }
        }

        const result = await promise
        if (!mounted) return
        activeMatchId = result.matchId

        const data = await fetchMatch(result.matchId)
        if (!mounted) return

        subscribe(result.matchId)
        applyMatch(data)

        // Fallback for projects where Realtime is not enabled yet: poll the
        // match row while waiting so joins/countdowns still progress.
        pollTimer = setInterval(async () => {
          if (!mounted || navigated) return
          try {
            const fresh = await fetchMatch(result.matchId)
            if (mounted && !navigated) applyMatch(fresh)
          } catch {
            // Transient fetch failures are fine; realtime is the primary path.
          }
        }, 5000)

        if (result.mode === 'friend' && result.inviteCode) setShowInvite(true)
      } catch (e) {
        if (!mounted) return
        setBusyLabel(null)
        setError(e.message || 'Failed to join match')
      }
    }

    init()

    return () => {
      mounted = false
      if (unsubscribe) unsubscribe()
      if (countdownTimer) clearInterval(countdownTimer)
      if (pollTimer) clearInterval(pollTimer)
      // If the user navigates away (browser back, tab to menu) before the
      // match starts, don't leave the opponent waiting forever.
      if (!navigated && activeMatchId && ['waiting', 'ready', 'countdown'].includes(latestStatus)) {
        abandonMatch(activeMatchId).catch(() => {})
      }
    }
  }, [initKey, initialMatchId, initialInviteCode, initialBoardType, initialGameTime, initialMode, myUserId])

  const handleReady = async () => {
    if (!match) return
    setActionError(null)
    try {
      await setMatchReady(match.id, true)
    } catch (e) {
      setActionError(e.message || 'Could not update ready state')
    }
  }

  const handleUnready = async () => {
    if (!match) return
    setActionError(null)
    try {
      await setMatchReady(match.id, false)
    } catch (e) {
      setActionError(e.message || 'Could not update ready state')
    }
  }

  const handleLeave = async () => {
    if (match && ['waiting', 'ready', 'countdown', 'playing'].includes(status)) {
      try {
        await abandonMatch(match.id)
      } catch (e) {
        console.warn('[multiplayer] abandonMatch failed:', e)
      }
    }
    onBack()
  }

  const copyInviteLink = async () => {
    if (!match?.invite_code) return
    const link = `${window.location.origin}/multiplayer?invite=${match.invite_code}`
    let ok = false
    try {
      ok = await copyToClipboard(link)
    } catch {
      ok = false
    }
    if (!ok) {
      setCopyError('Copy failed — select the code or link manually.')
      return
    }
    setCopyError(null)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  if (busyLabel && !match && !error) {
    return (
      <div className="multiplayer-lobby loading">
        <div className="lobby-spinner" aria-hidden />
        <p>{busyLabel}</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="multiplayer-lobby error">
        <IoClose className="error-icon" />
        <h3>Multiplayer error</h3>
        <p>{error}</p>
        <button className="btn-primary" onClick={onBack}>Back to Menu</button>
      </div>
    )
  }

  if (!match) return null

  const mode = initialMode === 'quick' ? 'quick' : (match.mode || initialMode)
  const host = players.find((p) => p.slot === 0)
  const opponent = players.find((p) => p.slot === 1)
  const me = players.find((p) => p.user_id === myUserId)
  const isCreator = mySlot === 0
  const bothReady = players.length === 2 && players.every((p) => p.is_ready)
  const isFinished = ['finished', 'cancelled', 'abandoned'].includes(status)

  const statusLabels = {
    waiting: 'Waiting for opponent...',
    ready: bothReady ? 'Both ready! Starting...' : 'Waiting for both players to ready up',
    countdown: `Game starts in ${countdown ?? 3}...`,
    playing: 'Game in progress...',
    finished: 'Game finished',
    cancelled: 'Match cancelled',
    abandoned: 'Match abandoned',
  }

  const inviteLink = match.invite_code
    ? `${window.location.origin}/multiplayer?invite=${match.invite_code}`
    : ''

  const renderPlayer = (player, slot, label) => {
    const isMe = player?.user_id === myUserId
    return (
      <div className={`player-slot slot-${slot} ${isMe ? 'me' : ''} ${player ? 'filled' : 'empty'}`}>
        <div className="slot-label">{label}</div>
        {player ? (
          <div className="player-card">
            <div className="player-avatar">
              {player.profiles?.username?.[0]?.toUpperCase() || '?'}
            </div>
            <div className="player-info">
              <div className="player-name">
                {player.profiles?.username || 'Unknown'}
                {isMe && <span className="you-badge">You</span>}
              </div>
              <div className="player-status">
                {status === 'waiting' || status === 'ready' ? (
                  <>
                    <span className={`ready-indicator ${player.is_ready ? 'ready' : ''}`} />
                    {player.is_ready ? 'Ready' : 'Not ready'}
                  </>
                ) : (
                  status
                )}
              </div>
            </div>
            {isMe && status !== 'playing' && !isFinished && (
              <button className="ready-btn" onClick={player.is_ready ? handleUnready : handleReady}>
                {player.is_ready ? 'Unready' : 'Ready'}
              </button>
            )}
          </div>
        ) : (
          <div className="empty-slot">
            <IoPersonAdd />
            <span>Waiting for opponent...</span>
          </div>
        )}
      </div>
    )
  }

  return (
    <section className="multiplayer-lobby">
      <div className="lobby-header">
        <button className="back-button" onClick={handleLeave}>
          <IoArrowBack />
        </button>
        <div className="lobby-title">
          <h2>{MODE_LABELS[mode] || 'Multiplayer'}</h2>
          <span className="mode-badge">{mode}</span>
        </div>
        <div className="lobby-meta">
          <span className="board-badge">{getBoardLabel(match.board_type)}</span>
          <span className="time-badge"><IoTimer /> {formatMatchTime(match.game_time)}</span>
        </div>
      </div>

      <div className="lobby-content">
        {/* Invite Code Panel */}
        {match.invite_code && (
          <div className={`invite-panel ${showInvite ? 'open' : ''}`}>
            <div className="invite-header" onClick={() => setShowInvite(!showInvite)}>
              <span>{showInvite ? 'Hide' : 'Share'} Invite Code</span>
              <IoShare />
            </div>
            {showInvite && (
              <div className="invite-body">
                <div className="invite-code-display">
                  <span className="code">{match.invite_code}</span>
                  <button className="copy-btn" onClick={copyInviteLink} title={copied ? 'Copied!' : 'Copy link'}>
                    {copied ? <IoCheckmarkCircle /> : <IoCopy />}
                  </button>
                </div>
                <p className="invite-hint">Send this code to a friend or share the link:</p>
                <div className="invite-link">
                  <input readOnly value={inviteLink} />
                  <button onClick={copyInviteLink}>{copied ? 'Copied!' : 'Copy'}</button>
                </div>
                {copyError && <p className="invite-error">{copyError}</p>}
              </div>
            )}
          </div>
        )}

        {/* Player Slots */}
        <div className="players-area">
          {renderPlayer(host, 0, 'Host')}
          {renderPlayer(opponent, 1, 'Opponent')}
        </div>

        {/* Countdown Overlay */}
        {status === 'countdown' && countdown !== null && (
          <div className="countdown-overlay">
            <div className="countdown-circle">
              {countdown > 0 ? countdown : 'GO!'}
            </div>
          </div>
        )}

        {/* Status Message */}
        <div className="status-message" data-status={status}>
          {statusLabels[status] || status}
        </div>

        {actionError && <p className="lobby-action-error">{actionError}</p>}

        {/* Game Info */}
        <div className="game-info">
          <div className="info-row">
            <IoGameController />
            <span>Board: {getBoardLabel(match.board_type)} ({match.board_type} letters)</span>
          </div>
          <div className="info-row">
            <IoTimer />
            <span>Time: {formatMatchTime(match.game_time)}</span>
          </div>
          {match.mode === 'ranked' && (
            <div className="info-row">
              <IoTrophy />
              <span>Ranked Match — ELO changes apply</span>
            </div>
          )}
          {match.mode === 'friend' && (
            <div className="info-row">
              <IoLockClosed />
              <span>Private Match — Invite only</span>
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="lobby-actions">
          {status === 'waiting' && isCreator && match.invite_code && (
            <button className="btn-secondary" onClick={() => setShowInvite(true)}>
              <IoShare /> Share Invite
            </button>
          )}
          {status === 'ready' && me && !me.is_ready && (
            <button className="btn-primary" onClick={handleReady}>
              <IoCheckmarkCircle /> I'm Ready
            </button>
          )}
          {isFinished && (
            <button className="btn-primary" onClick={onBack}>
              <IoArrowBack /> Back to Menu
            </button>
          )}
          {!isFinished && status !== 'playing' && (
            <button className="btn-secondary" onClick={handleLeave}>
              <IoClose /> Leave Match
            </button>
          )}
        </div>
      </div>
    </section>
  )
}

export default MultiplayerLobby
