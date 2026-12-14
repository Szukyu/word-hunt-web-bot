import { useState, useEffect } from 'react';
import './App.css';
import Navbar from './components/Navbar/Navbar.jsx';
import Option from './components/Option/Option.jsx';
import Auth from './components/Auth/Auth.jsx';
import Stats from './components/Stats/Stats.jsx';
import ThemePage from './components/ThemePage/ThemePage.jsx';
import Daily from './components/Daily/Daily.jsx';
import Leaderboard from './components/Leaderboard/Leaderboard.jsx';
import Multiplayer from './components/Multiplayer/Multiplayer.jsx';
import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import { ThemeProvider } from './themes/ThemeContext.jsx';
import { ensureTodaysDailyPuzzles } from './lib/daily.js';

const readMultiplayerEntry = () => {
  const params = new URLSearchParams(window.location.search);
  const inviteCode = params.get('invite');
  const matchId = params.get('match');
  const boardType = Number(params.get('board'));
  const gameTime = Number(params.get('time'));
  return {
    mode: 'menu',
    inviteCode,
    matchId,
    boardType: Number.isFinite(boardType) && boardType > 0 ? boardType : null,
    gameTime: Number.isFinite(gameTime) && gameTime > 0 ? gameTime : null,
  };
};

const AppContent = () => {
  const { user, signOut } = useAuth();
  const [resetKey, setResetKey] = useState(0);
  const [showAuth, setShowAuth] = useState(false);
  const [multiplayerEntry, setMultiplayerEntry] = useState(readMultiplayerEntry);
  const [view, setView] = useState(() => {
    const entry = readMultiplayerEntry();
    if (window.location.pathname === '/multiplayer' || entry.inviteCode || entry.matchId) {
      return 'multiplayer';
    }
    return 'option';
  });

  const resetOption = () => {
    setResetKey(prev => prev + 1);
  };

  const handleLogin = () => {
    setShowAuth(true);
  };

  const handleCloseAuth = () => {
    setShowAuth(false);
    // Resume an invite/match deep link, or the multiplayer gate, after sign-in.
    const pendingEntry = multiplayerEntry?.inviteCode || multiplayerEntry?.matchId;
    setView(view === 'multiplayer' || pendingEntry ? 'multiplayer' : 'option');
  };

  const handleSignOut = () => {
    signOut();
    setView('option');
    resetOption();
  };

  const handleReset = () => {
    setShowAuth(false);
    setView('option');
    resetOption();
  };

  const handleViewStats = () => {
    setView('stats');
  };

  const handleViewThemes = () => {
    setShowAuth(false);
    setView('themes');
  };

  const handleBackToOption = () => {
    setView('option');
  };

  const handleViewDaily = () => {
    setShowAuth(false);
    setView('daily');
    if (window.location.pathname !== '/daily') window.history.pushState({}, '', '/daily');
  };

  const handleViewLeaderboard = () => {
    setShowAuth(false);
    setView('leaderboard');
    if (window.location.pathname !== '/leaderboard') window.history.pushState({}, '', '/leaderboard');
  };

  const handleViewMultiplayer = (mode = 'menu', boardType = null, gameTime = null) => {
    setShowAuth(false);
    setMultiplayerEntry({ mode, boardType, gameTime, inviteCode: null, matchId: null });
    setView('multiplayer');
    if (window.location.pathname !== '/multiplayer' || window.location.search) {
      window.history.pushState({}, '', '/multiplayer');
    }
  };

  const handleBackFromMultiplayer = () => {
    setMultiplayerEntry({ mode: 'menu', boardType: null, gameTime: null, inviteCode: null, matchId: null });
    setShowAuth(false);
    setView('option');
    if (window.location.pathname !== '/' || window.location.search) {
      window.history.pushState({}, '', '/');
    }
  };

  // Ensure today's daily puzzle exists even if user never opens Daily view (first app load creates it)
  useEffect(() => {
    ensureTodaysDailyPuzzles().catch(() => {})
  }, [])

  // Deep-link support: /daily, /leaderboard, /multiplayer
  useEffect(() => {
    if (window.location.pathname === '/daily') setView('daily');
    if (window.location.pathname === '/leaderboard') setView('leaderboard');
    if (window.location.pathname === '/multiplayer') setView('multiplayer');
    const onPop = () => {
      if (window.location.pathname === '/daily') setView('daily');
      else if (window.location.pathname === '/leaderboard') setView('leaderboard');
      else if (window.location.pathname === '/multiplayer') setView('multiplayer');
      else if ((view === 'daily' || view === 'leaderboard' || view === 'multiplayer') && !['/daily','/leaderboard','/multiplayer'].includes(window.location.pathname)) setView('option');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [view]);

  const renderView = () => {
    if (showAuth) return <Auth onClose={handleCloseAuth} />;
    if (view === 'stats') return <Stats onBack={handleBackToOption} />;
    if (view === 'themes') return <ThemePage onBack={handleBackToOption} />;
    if (view === 'daily') return <Daily />;
    if (view === 'leaderboard') return <Leaderboard onBack={handleBackToOption} />;
    if (view === 'multiplayer') {
      return (
        <Multiplayer
          key={`${multiplayerEntry?.mode || 'menu'}:${multiplayerEntry?.matchId || ''}:${multiplayerEntry?.inviteCode || ''}`}
          onBack={handleBackFromMultiplayer}
          initialMode={multiplayerEntry?.mode || 'menu'}
          initialBoardType={multiplayerEntry?.boardType ?? null}
          initialGameTime={multiplayerEntry?.gameTime ?? null}
          matchId={multiplayerEntry?.matchId || null}
          inviteCode={multiplayerEntry?.inviteCode || null}
        />
      )
    }
    return <Option key={resetKey} />;
  };

  return (
    <div className="App">
      <Navbar 
        onReset={handleReset} 
        onViewThemes={handleViewThemes}
        onLogin={handleLogin}
        user={user}
        onSignOut={handleSignOut}
        onViewStats={handleViewStats}
        onViewDaily={handleViewDaily}
        onViewLeaderboard={handleViewLeaderboard}
        onViewMultiplayer={handleViewMultiplayer}
      />
      {renderView()}
    </div>
  );
};

function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <AppContent />
      </AuthProvider>
    </ThemeProvider>
  );
}

export default App;
