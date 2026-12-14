import { useState, useEffect, useCallback } from 'react'
import { IoArrowBack, IoFlash, IoPeople, IoPlayCircle } from 'react-icons/io5'
import MultiplayerLobby from './MultiplayerLobby'
import MultiplayerPlay from './MultiplayerPlay'
import MultiplayerResults from './MultiplayerResults'
import { useAuth } from '../../context/AuthContext'
import useLoad from '../../hooks/load'
import { fetchMyActiveMatch, getBoardLabel, formatMatchTime } from '../../lib/multiplayer'
import './Multiplayer.css'

const MultiplayerMenu = ({ user, activeMatch, onQuickPlay, onFriend, onResume, onBack }) => (
  <section className="multiplayer-lobby multiplayer-menu">
    <div className="lobby-header">
      <button className="back-button" onClick={onBack} aria-label="Back to menu">
        <IoArrowBack />
      </button>
      <div className="lobby-title">
        <h2>Multiplayer</h2>
        <span className="mode-badge">1v1</span>
      </div>
    </div>

    <div className="lobby-content">
      <div className="menu-intro">
        <h1>Play head-to-head</h1>
        <p>Same board, same timer. Find more words than your opponent.</p>
      </div>

      {activeMatch && (
        <button className="resume-banner" onClick={onResume}>
          <IoPlayCircle className="menu-icon" />
          <span>
            <strong>Resume match</strong>
            <small>
              {getBoardLabel(activeMatch.board_type)} · {formatMatchTime(activeMatch.game_time)} · {activeMatch.status}
            </small>
          </span>
        </button>
      )}

      <div className="menu-cards">
        <button className="menu-card" onClick={onQuickPlay} disabled={!user}>
          <IoFlash className="menu-icon" />
          <h3>Quick Play</h3>
          <p>Get matched with the next available player.</p>
          <span className="menu-cta">Find opponent →</span>
        </button>

        <button className="menu-card" onClick={onFriend} disabled={!user}>
          <IoPeople className="menu-icon" />
          <h3>Invite a Friend</h3>
          <p>Create a private match and share a six-character code.</p>
          <span className="menu-cta">Create invite →</span>
        </button>
      </div>

      {!user && (
        <p className="menu-note">Sign in from the navigation bar to play multiplayer.</p>
      )}
    </div>
  </section>
)

const Multiplayer = ({
  onBack,
  initialMode = 'menu',
  initialBoardType,
  initialGameTime,
  matchId: urlMatchId,
  inviteCode: urlInviteCode,
}) => {
  const { user } = useAuth()
  const { englishWords, wordStarts, loading: dictionaryLoading, error: dictionaryError } = useLoad()
  const [phase, setPhase] = useState('lobby') // 'lobby' | 'playing' | 'results'
  const [mode, setMode] = useState(initialMode || 'menu')
  const [matchId, setMatchId] = useState(urlMatchId || null)
  const [inviteCode, setInviteCode] = useState(urlInviteCode || null)
  const [gameResult, setGameResult] = useState(null)
  const [activeMatch, setActiveMatch] = useState(null)

  // Offer a way back into a match that was left open (refresh, tab switch).
  useEffect(() => {
    const onMenu = phase === 'lobby' && mode === 'menu' && !matchId && !inviteCode
    if (!user || !onMenu) return undefined
    let cancelled = false
    fetchMyActiveMatch()
      .then((match) => { if (!cancelled) setActiveMatch(match) })
      .catch(() => { if (!cancelled) setActiveMatch(null) })
    return () => { cancelled = true }
  }, [user, phase, mode, matchId, inviteCode])

  // The lobby dispatches this once the countdown reaches zero.
  useEffect(() => {
    const handler = (event) => {
      const { matchId: newMatchId } = event.detail || {}
      if (!newMatchId) return
      setMatchId(newMatchId)
      setPhase('playing')
    }
    window.addEventListener('multiplayer:start', handler)
    return () => window.removeEventListener('multiplayer:start', handler)
  }, [])

  const clearEntryQuery = useCallback(() => {
    if (window.location.search) {
      window.history.replaceState({}, '', '/multiplayer')
    }
  }, [])

  const returnToMenu = useCallback(() => {
    clearEntryQuery()
    setPhase('lobby')
    setMode('menu')
    setMatchId(null)
    setInviteCode(null)
    setGameResult(null)
  }, [clearEntryQuery])

  const handleGameEnd = useCallback((result) => {
    setGameResult(result)
    setPhase('results')
  }, [])

  const handleSelectMode = useCallback((nextMode) => {
    clearEntryQuery()
    setMode(nextMode)
    setMatchId(null)
    setInviteCode(null)
    setGameResult(null)
    setPhase('lobby')
  }, [clearEntryQuery])

  const handleResume = useCallback(() => {
    if (!activeMatch) return
    setMatchId(activeMatch.id)
    setInviteCode(null)
    setMode(activeMatch.mode || 'quick')
    setGameResult(null)
    setPhase(activeMatch.status === 'playing' ? 'playing' : 'lobby')
  }, [activeMatch])

  if (!user) {
    return (
      <section className="multiplayer-lobby multiplayer-menu">
        <div className="lobby-header">
          <button className="back-button" onClick={onBack} aria-label="Back to menu">
            <IoArrowBack />
          </button>
          <div className="lobby-title">
            <h2>Multiplayer</h2>
          </div>
        </div>
        <div className="lobby-content">
          <p className="menu-note">Sign in from the navigation bar to play multiplayer.</p>
          <button className="btn-secondary" onClick={onBack}>
            <IoArrowBack /> Back to Menu
          </button>
        </div>
      </section>
    )
  }

  if (phase === 'lobby') {
    const showingMenu = !matchId && !inviteCode && mode === 'menu'

    if (showingMenu) {
      return (
        <MultiplayerMenu
          user={user}
          activeMatch={activeMatch}
          onQuickPlay={() => handleSelectMode('quick')}
          onFriend={() => handleSelectMode('friend')}
          onResume={handleResume}
          onBack={onBack}
        />
      )
    }

    return (
      <MultiplayerLobby
        onBack={returnToMenu}
        matchId={matchId}
        inviteCode={inviteCode}
        boardType={initialBoardType}
        gameTime={initialGameTime}
        mode={mode}
      />
    )
  }

  if (phase === 'playing') {
    if (dictionaryLoading) {
      return (
        <div className="multiplayer-lobby loading">
          <div className="lobby-spinner" aria-hidden />
          <p>Loading word list...</p>
        </div>
      )
    }

    if (dictionaryError) {
      return (
        <div className="multiplayer-lobby error">
          <h3>Could not load the word list</h3>
          <p>{dictionaryError}</p>
          <button className="btn-primary" onClick={returnToMenu}>Back to Menu</button>
        </div>
      )
    }

    return (
      <MultiplayerPlay
        matchId={matchId}
        onBack={returnToMenu}
        onGameEnd={handleGameEnd}
        englishWords={englishWords}
        wordStarts={wordStarts}
      />
    )
  }

  if (phase === 'results' && gameResult) {
    return (
      <MultiplayerResults
        {...gameResult}
        onPlayAgain={returnToMenu}
        onBack={returnToMenu}
        myUserId={user?.id}
      />
    )
  }

  return null
}

export default Multiplayer
