'use client';

import { useState, useEffect, useMemo, useRef, useCallback, Suspense } from 'react';
import { escapeHtml, formatDuration, tieBreakRule } from '@/lib/scoring';
import { getTieBreak } from '@/lib/preferences';
import { NEW_BREAK, breakRemainingMs, startBreak, stopBreak } from '@/lib/breakTimer';
import {
  addEvent,
  applyEvent,
  describeLastEvent,
  noLetWinner,
  replay,
  secondsBetween,
  undo,
  type GameRecord,
  type MatchEvent,
  type MatchState,
} from '@/lib/matchLog';
import { loadMatch, matchUrl, newMatchId, saveMatch, type SavedMatch } from '@/lib/savedMatch';
import { useSearchParams, useRouter } from 'next/navigation';
import { useMatchPersistence } from '../../../hooks/useMatchPersistence';

/** Reads the match from this device (or starts it) before showing the scoring screen. */
function GamePageContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const id = searchParams.get('match');
  const [saved, setSaved] = useState<SavedMatch | null>(null);

  // Read after mount: storage is browser-only.
  useEffect(() => {
    const player1 = searchParams.get('player1') || 'Player 1';
    const player2 = searchParams.get('player2') || 'Player 2';
    const now = Date.now();
    const fresh: SavedMatch = {
      id: id ?? newMatchId(),
      log: {
        setup: {
          player1,
          player2,
          format: searchParams.get('format') === 'best-of-5' ? 'best-of-5' : 'best-of-3',
          // 10-10 rule chosen on the match format screen.
          tieBreak: getTieBreak(),
          firstServer: searchParams.get('server') === player2 ? player2 : player1,
          startedAt: now,
        },
        events: [],
      },
      breakTimer: NEW_BREAK,
      cloud: null,
      savedAt: now,
    };
    if (!id) {
      // An address without a match id: give it one, so a reload finds this match again.
      router.replace(matchUrl(fresh.id, fresh.log));
      return;
    }
    setSaved((current) => (current?.id === id ? current : (loadMatch(id) ?? fresh)));
  }, [id, router, searchParams]);

  if (!saved || saved.id !== id) return <div>Loading...</div>;
  return <ScoringScreen key={saved.id} saved={saved} setSaved={setSaved} />;
}

function ScoringScreen({
  saved,
  setSaved,
}: {
  saved: SavedMatch;
  setSaved: React.Dispatch<React.SetStateAction<SavedMatch | null>>;
}) {
  const router = useRouter();
  const { log, breakTimer } = saved;
  const { player1, player2, format: matchFormat, tieBreak, startedAt } = log.setup;
  const state: MatchState = useMemo(() => replay(log), [log]);
  const {
    phase,
    gameNumber,
    score1: player1Score,
    score2: player2Score,
    games1: player1Games,
    games2: player2Games,
    server: currentServer,
    servingSide: lastServingSide,
    games: gameHistory,
    gameWinner,
    matchWinner,
  } = state;
  const matchCompleted = phase === 'complete';

  // Keep the match on this device after every change, so a reload carries on from here.
  const [storedHere, setStoredHere] = useState(true);
  useEffect(() => setStoredHere(saveMatch(saved)), [saved]);

  // And in the referee's account, if they are signed in.
  const onCreated = useCallback(
    (cloud: NonNullable<SavedMatch['cloud']>) => setSaved((match) => match && { ...match, cloud }),
    [setSaved],
  );
  const { matchId, isUserLoggedIn } = useMatchPersistence({ saved, state, onCreated });

  // One clock drives the match, game and break timers.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (matchCompleted) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [matchCompleted]);

  const totalMatchDuration = secondsBetween(startedAt, state.endedAt ?? now);
  const gameInProgress = phase === 'rally' || phase === 'choose-side' || phase === 'choose-start-side';
  const currentGameDuration = gameInProgress
    ? secondsBetween(state.gameStartedAt, now)
    : (gameHistory.at(-1)?.duration ?? 0);
  const breakTimeRemaining = Math.ceil(breakRemainingMs(breakTimer, now) / 1000);
  const timerRunning = breakTimer.startedAt !== null && breakTimeRemaining > 0;

  // Toast notification for scoring feedback
  const [toast, setToast] = useState<{ message: string; type: 'score' | 'handout' } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  const showToast = (message: string, type: 'score' | 'handout', ms = 3000) => {
    clearTimeout(toastTimer.current);
    setToast({ message, type });
    toastTimer.current = setTimeout(() => setToast(null), ms);
  };

  // Fault decision workflow
  const [showFaultModal, setShowFaultModal] = useState(false);
  const [faultStep, setFaultStep] = useState<'decision' | 'player'>('decision');
  const [selectedFaultType, setSelectedFaultType] = useState<'stroke' | 'no-let' | null>(null);

  const record = (event: MatchEvent) =>
    setSaved((match) => {
      if (!match) return match;
      const updated = addEvent(match.log, event);
      if (updated === match.log) return match;
      return {
        ...match,
        log: updated,
        // A rally may end the game: the break always starts from a full minute.
        breakTimer: event.type === 'rally' ? NEW_BREAK : match.breakTimer,
        savedAt: event.at,
      };
    });

  const lastEvent = describeLastEvent(log);
  const handleUndo = () => {
    if (!lastEvent) return;
    setSaved((match) => match && { ...match, log: undo(match.log), savedAt: Date.now() });
    setNow(Date.now());
    showToast(`Undone: ${lastEvent}`, 'handout', 2000);
  };

  const handlePlayerScore = (winner: string) => {
    const event: MatchEvent = { type: 'rally', winner, at: Date.now() };
    const handout = applyEvent(log.setup, state, event)?.phase === 'choose-side';
    record(event);
    showToast(handout ? `${winner} scores! Handout!` : `${winner} scores!`, handout ? 'handout' : 'score', 2000);
  };

  const handleSideSelection = (side: 'left' | 'right') => record({ type: 'side', side, at: Date.now() });

  const setBreakTimer = (change: typeof startBreak) => {
    const at = Date.now();
    setNow(at);
    setSaved((match) => match && { ...match, breakTimer: change(match.breakTimer, at), savedAt: at });
  };

  const startNextGame = () => {
    const at = Date.now();
    setNow(at);
    record({ type: 'next-game', at });
  };

  const handleFoulCall = () => {
    setShowFaultModal(true);
    setFaultStep('decision');
    setSelectedFaultType(null);
  };

  const handleFaultDecision = (faultType: 'let' | 'stroke' | 'no-let') => {
    if (faultType === 'let') {
      // Let: just logged, the point is replayed.
      record({ type: 'let', at: Date.now() });
      showToast('Let called - Point replayed', 'handout');
      setShowFaultModal(false);
    } else {
      // Stroke: who gets the point. No Let: who asked for the let.
      setSelectedFaultType(faultType);
      setFaultStep('player');
    }
  };

  const handleFaultPlayerSelection = (player: string) => {
    if (!selectedFaultType) return;
    // Either way it counts like any other rally, so it can be a hand-out or end the game.
    const winner = selectedFaultType === 'no-let' ? noLetWinner(player, log.setup) : player;
    record({ type: 'rally', winner, call: selectedFaultType, at: Date.now() });
    showToast(selectedFaultType === 'stroke' ? `Stroke to ${winner}!` : `No let. Point to ${winner}`, 'score');
    setShowFaultModal(false);
  };

  const printSpecificGameTranscript = (game: GameRecord) => {
    const printWindow = window.open('', '_blank');
    if (!printWindow) return;

    const printContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Game ${game.gameNumber} Transcript</title>
          <style>
            body { 
              font-family: Arial, sans-serif; 
              margin: 20px; 
              line-height: 1.6; 
            }
            .header { 
              text-align: center; 
              border-bottom: 2px solid #333; 
              padding-bottom: 20px; 
              margin-bottom: 30px; 
            }
            .match-info { 
              display: flex; 
              justify-content: space-between; 
              margin-bottom: 20px; 
            }
            .game-summary { 
              background: #f5f5f5; 
              padding: 15px; 
              border-radius: 8px; 
              margin-bottom: 20px; 
            }
            .points-table { 
              width: 100%; 
              border-collapse: collapse; 
              margin-top: 20px; 
            }
            .points-table th, .points-table td { 
              border: 1px solid #ddd; 
              padding: 8px; 
              text-align: center; 
            }
            .points-table th { 
              background-color: #f2f2f2; 
              font-weight: bold; 
            }
            .handout { 
              background-color: #fff3cd; 
            }
            .fault {
              background-color: #f8d7da;
              border-left: 3px solid #dc3545;
            }
            @media print { 
              body { margin: 0; } 
            }
          </style>
        </head>
        <body>
          <div class="header">
            <h1>Squash Match Transcript</h1>
            <h2>Game ${game.gameNumber}</h2>
          </div>
          
          <div class="match-info">
            <div><strong>Match Format:</strong> ${matchFormat === 'best-of-3' ? 'Best of 3' : 'Best of 5'}</div>
            <div><strong>Date:</strong> ${new Date().toLocaleDateString()}</div>
            <div><strong>Time:</strong> ${new Date().toLocaleTimeString()}</div>
          </div>
          
          <div class="game-summary">
            <h3>Game Summary</h3>
            <p><strong>Players:</strong> ${escapeHtml(player1)} vs ${escapeHtml(player2)}</p>
            <p><strong>Winner:</strong> ${escapeHtml(game.winner)}</p>
            <p><strong>Final Score:</strong> ${game.finalScore}</p>
            <p><strong>Game Duration:</strong> ${formatDuration(game.duration)}</p>
            <p><strong>Start Time:</strong> ${game.startTime.toLocaleTimeString()}</p>
            <p><strong>End Time:</strong> ${game.endTime.toLocaleTimeString()}</p>
            <p><strong>Total Points:</strong> ${game.points.length}</p>
          </div>
          
          <h3>Point-by-Point Breakdown</h3>
          <table class="points-table">
            <thead>
              <tr>
                <th>Point #</th>
                <th>Scorer</th>
                <th>Score</th>
                <th>Server</th>
                <th>Serving Side</th>
                <th>Handout</th>
              </tr>
            </thead>
            <tbody>
              ${game.points.map((point, index) => `
                <tr class="${point.isHandout ? 'handout' : ''}">
                  <td>${index + 1}</td>
                  <td><strong>${escapeHtml(point.scorer)}</strong></td>
                  <td>${point.score}</td>
                  <td>${escapeHtml(point.server)}</td>
                  <td>${point.servingSide}</td>
                  <td>${point.isHandout ? '✓' : ''}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
          
          <div style="margin-top: 30px; text-align: center; color: #666; font-size: 12px;">
            Generated by Squash Ref Support App
          </div>
        </body>
      </html>
    `;

    printWindow.document.write(printContent);
    printWindow.document.close();
    printWindow.print();
  };

  const printMatchTranscript = () => {
    const printWindow = window.open('', '_blank');
    if (!printWindow) return;

    const printContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Complete Match Transcript</title>
          <style>
            body { 
              font-family: Arial, sans-serif; 
              margin: 20px; 
              line-height: 1.6; 
            }
            .header { 
              text-align: center; 
              border-bottom: 2px solid #333; 
              padding-bottom: 20px; 
              margin-bottom: 30px; 
            }
            .match-info { 
              display: flex; 
              justify-content: space-between; 
              margin-bottom: 20px; 
            }
            .match-summary { 
              background: #e8f5e8; 
              padding: 20px; 
              border-radius: 8px; 
              margin-bottom: 30px; 
              border-left: 5px solid #28a745; 
            }
            .game-section { 
              margin-bottom: 40px; 
              page-break-inside: avoid; 
            }
            .game-header { 
              background: #f8f9fa; 
              padding: 10px; 
              border-radius: 5px; 
              margin-bottom: 15px; 
              border-left: 3px solid #007bff; 
            }
            .points-table { 
              width: 100%; 
              border-collapse: collapse; 
              margin-top: 10px; 
              font-size: 12px; 
            }
            .points-table th, .points-table td { 
              border: 1px solid #ddd; 
              padding: 6px; 
              text-align: center; 
            }
            .points-table th { 
              background-color: #f2f2f2; 
              font-weight: bold; 
            }
            .handout { 
              background-color: #fff3cd; 
            }
            .fault {
              background-color: #f8d7da;
              border-left: 3px solid #dc3545;
            }
            @media print { 
              body { margin: 0; } 
              .game-section { page-break-inside: avoid; } 
            }
          </style>
        </head>
        <body>
          <div class="header">
            <h1>Complete Squash Match Transcript</h1>
            <h2>${escapeHtml(player1)} vs ${escapeHtml(player2)}</h2>
          </div>
          
          <div class="match-info">
            <div><strong>Match Format:</strong> ${matchFormat === 'best-of-3' ? 'Best of 3' : 'Best of 5'}</div>
            <div><strong>Date:</strong> ${new Date().toLocaleDateString()}</div>
            <div><strong>Time:</strong> ${new Date().toLocaleTimeString()}</div>
          </div>
          
          <div class="match-summary">
            <h3>Match Result</h3>
            <p><strong>Winner:</strong> ${escapeHtml(matchWinner ?? '')}</p>
            <p><strong>Final Score:</strong> ${escapeHtml(player1)} ${player1Games} - ${player2Games} ${escapeHtml(player2)}</p>
            <p><strong>Match Duration:</strong> ${formatDuration(totalMatchDuration)}</p>
            <p><strong>Match Start:</strong> ${new Date(startedAt).toLocaleTimeString()}</p>
            <p><strong>Games Played:</strong> ${gameHistory.length}</p>
            <p><strong>Total Points:</strong> ${gameHistory.reduce((total, game) => total + game.points.length, 0)}</p>
            <div style="margin-top: 15px;">
              <strong>Game Durations:</strong>
              <ul style="margin: 5px 0 0 20px; padding: 0;">
                ${gameHistory.map(game => `
                  <li>Game ${game.gameNumber}: ${formatDuration(game.duration)} (${game.startTime.toLocaleTimeString()} - ${game.endTime.toLocaleTimeString()})</li>
                `).join('')}
              </ul>
            </div>
          </div>
          
          ${gameHistory.map(game => `
            <div class="game-section">
              <div class="game-header">
                <h3>Game ${game.gameNumber} - Winner: ${escapeHtml(game.winner)} (${game.finalScore}) - Duration: ${formatDuration(game.duration)}</h3>
              </div>
              
              <table class="points-table">
                <thead>
                  <tr>
                    <th>Point #</th>
                    <th>Scorer</th>
                    <th>Score</th>
                    <th>Server</th>
                    <th>Side</th>
                    <th>Handout</th>
                  </tr>
                </thead>
                <tbody>
                  ${game.points.map((point, index) => `
                    <tr class="${point.isHandout ? 'handout' : ''}">
                      <td>${index + 1}</td>
                      <td><strong>${escapeHtml(point.scorer)}</strong></td>
                      <td>${point.score}</td>
                      <td>${escapeHtml(point.server)}</td>
                      <td>${point.servingSide}</td>
                      <td>${point.isHandout ? '✓' : ''}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          `).join('')}
          
          <div style="margin-top: 30px; text-align: center; color: #666; font-size: 12px;">
            Generated by Squash Ref Support App
          </div>
        </body>
      </html>
    `;

    printWindow.document.write(printContent);
    printWindow.document.close();
    printWindow.print();
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 flex items-center justify-center p-4">
      <div className="max-w-2xl w-full">
        {/* Toast Notification */}
        {toast && (
          <div className={`
            fixed top-4 left-1/2 transform -translate-x-1/2 z-50 px-6 py-3 rounded-lg font-semibold text-white shadow-lg transition-all duration-300
            ${toast.type === 'handout' ? 'bg-orange-500' : 'bg-green-500'}
          `}>
            {toast.message}
          </div>
        )}

        {/* Match Header */}
        <div className="text-center mb-8">
          <h1 className="text-2xl font-bold text-gray-900 mb-2">
            {matchFormat === 'best-of-3' ? 'Best of 3' : 'Best of 5'} Match
          </h1>
          <div className="text-lg text-gray-600 mb-4">
            Game {gameNumber}
          </div>
          
          {/* Match Score */}
          <div className="flex justify-center items-center gap-8 mb-6">
            <div className="text-center">
              <div className="text-sm text-gray-500 mb-1">Games Won</div>
              <div className="text-2xl font-bold text-blue-600">{player1Games}</div>
              <div className="text-lg font-medium text-gray-700">{player1}</div>
            </div>
            <div className="text-3xl font-bold text-gray-400">-</div>
            <div className="text-center">
              <div className="text-sm text-gray-500 mb-1">Games Won</div>
              <div className="text-2xl font-bold text-green-600">{player2Games}</div>
              <div className="text-lg font-medium text-gray-700">{player2}</div>
            </div>
          </div>
        </div>

        {/* Current Game Score */}
        <div className="bg-white rounded-2xl shadow-lg p-8 mb-6">
          <div className="text-center mb-6">
            <h2 className="text-xl font-semibold text-gray-900 mb-4">Current Game Score</h2>
            <div className="flex justify-center items-center gap-8">
              <div className="text-center">
                <div className="text-4xl font-bold text-blue-600 mb-2">{player1Score}</div>
                <div className={`text-lg font-medium ${currentServer === player1 ? 'text-blue-600 font-bold' : 'text-gray-700'}`}>
                  {player1} {currentServer === player1 && '(Serving)'}
                </div>
              </div>
              <div className="text-3xl font-bold text-gray-400">-</div>
              <div className="text-center">
                <div className="text-4xl font-bold text-green-600 mb-2">{player2Score}</div>
                <div className={`text-lg font-medium ${currentServer === player2 ? 'text-green-600 font-bold' : 'text-gray-700'}`}>
                  {player2} {currentServer === player2 && '(Serving)'}
                </div>
              </div>
            </div>
          </div>

          {/* Serving Info */}
          <div className="text-center text-sm text-gray-500 mb-6">
            {currentServer} is serving from the {lastServingSide} side
          </div>

          {/* Timing Information */}
          <div className="bg-gray-50 rounded-lg p-4 mb-6">
            <div className="grid grid-cols-2 gap-4 text-center mb-4">
              <div>
                <div className="text-sm text-gray-500 mb-1">Current Game</div>
                <div className="text-lg font-bold text-blue-600">{formatDuration(currentGameDuration)}</div>
              </div>
              <div>
                <div className="text-sm text-gray-500 mb-1">Total Match</div>
                <div className="text-lg font-bold text-green-600">{formatDuration(totalMatchDuration)}</div>
              </div>
            </div>
            
            {/* Save Status */}
            {isUserLoggedIn && (
              <div className="text-center text-sm">
                <span className="text-green-600">💾 Match auto-saving</span>
                {matchId && (
                  <span className="text-gray-500 ml-2">ID: {matchId.slice(-6)}</span>
                )}
              </div>
            )}
            {!isUserLoggedIn && (
              <div className="text-center text-sm text-orange-600">
                {storedHere ? 'Guest mode - kept on this device only' : '⚠️ Guest mode - Match not being saved'}
              </div>
            )}
            {!storedHere && (
              <div className="text-center text-sm text-red-600 mt-1">
                This browser is blocking storage, so don&apos;t reload the page during the match.
              </div>
            )}
          </div>
        </div>

        {/* Scoring Buttons */}
        <div className="grid grid-cols-1 gap-4 mb-6">
          {matchCompleted ? (
            /* Match Completion Screen */
            <div className="bg-white rounded-2xl shadow-lg p-8">
              <div className="text-center mb-8">
                <h2 className="text-3xl font-bold text-gray-900 mb-4">🏆 Match Complete!</h2>
                <div className="bg-gradient-to-r from-green-50 to-blue-50 rounded-lg p-6 mb-6">
                  <p className="text-2xl font-bold text-green-700 mb-3">
                    Match Winner: {matchWinner}
                  </p>
                  <p className="text-xl text-gray-700 mb-2">
                    Final Match Score: {player1} {player1Games} - {player2Games} {player2}
                  </p>
                  <p className="text-lg text-gray-600">
                    {matchFormat === 'best-of-3' ? 'Best of 3' : 'Best of 5'} Match
                  </p>
                </div>
              </div>

              {/* Game Results Summary */}
              <div className="mb-8">
                <h3 className="text-xl font-semibold text-gray-900 mb-4">Game Results</h3>
                <div className="grid gap-3">
                  {gameHistory.map((game, index) => (
                    <div key={index} className="flex justify-between items-center bg-gray-50 rounded-lg p-4">
                      <div>
                        <span className="font-medium">Game {game.gameNumber}: </span>
                        <span className="font-bold text-green-600">{game.winner}</span>
                        <span className="text-gray-600 ml-2">({game.finalScore})</span>
                        <span className="text-gray-500 ml-2">- {formatDuration(game.duration)}</span>
                      </div>
                      <button
                        onClick={() => printSpecificGameTranscript(game)}
                        className="px-4 py-2 bg-blue-500 hover:bg-blue-600 text-white rounded-lg font-medium transition-colors text-sm"
                      >
                        📄 Print Game {game.gameNumber}
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              {/* Match Actions */}
              <div className="grid grid-cols-1 gap-4">
                <button
                  onClick={printMatchTranscript}
                  className="p-4 bg-blue-500 hover:bg-blue-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  📋 Print Complete Match Transcript
                </button>
                <button
                  onClick={() => router.push('/dashboard')}
                  className="p-4 bg-purple-500 hover:bg-purple-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  📊 Back to Dashboard
                </button>
                <button
                  onClick={() => router.push('/')}
                  className="p-4 bg-green-500 hover:bg-green-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  🏠 New Match
                </button>
              </div>

              <div className="text-center mt-6">
                <p className="text-sm text-gray-500">
                  🎉 Congratulations {matchWinner} on winning the match!
                </p>
              </div>
            </div>
          ) : phase === 'break' ? (
            /* Break Timer between Games */
            <div className="bg-white rounded-2xl shadow-lg p-8">
              <div className="text-center mb-6">
                <h3 className="text-2xl font-bold text-gray-900 mb-2">🎉 Game Complete!</h3>
                <div className="bg-green-50 rounded-lg p-4 mb-4">
                  <p className="text-xl font-bold text-green-700 mb-2">
                    Game {gameNumber} Winner: {gameWinner}
                  </p>
                  <p className="text-lg text-gray-600">
                    Final Score: {gameHistory.at(-1)?.finalScore}
                  </p>
                  <p className="text-sm text-gray-500 mt-2">
                    Total Points Played: {gameHistory.at(-1)?.points.length}
                  </p>
                </div>
                
                <div className="bg-blue-50 rounded-lg p-3 mb-4">
                  <p className="text-md text-blue-700 font-medium">
                    Match Score: {player1} {player1Games} - {player2Games} {player2}
                  </p>
                </div>
                
                <p className="text-md text-gray-500">
                  1-minute break before Game {gameNumber + 1}
                </p>
              </div>
              
              {/* Timer Display */}
              <div className="text-center mb-8">
                <style jsx>{`
                  .flash-red {
                    animation: flash 0.8s infinite;
                  }
                  @keyframes flash {
                    0%, 50% { opacity: 1; }
                    51%, 100% { opacity: 0.3; }
                  }
                `}</style>
                <div className={`
                  text-6xl font-bold mb-4 transition-all duration-300
                  ${breakTimeRemaining <= 15 ? 'text-red-500 flash-red' : 'text-blue-600'}
                `}>
                  {Math.floor(breakTimeRemaining / 60)}:{(breakTimeRemaining % 60).toString().padStart(2, '0')}
                </div>
                <div className={`
                  text-lg font-medium
                  ${timerRunning ? 'text-green-600' : 'text-gray-500'}
                `}>
                  {timerRunning ? '⏱️ Timer Running' : '⏸️ Timer Stopped'}
                </div>
                {breakTimeRemaining <= 15 && (
                  <div className="text-red-500 font-bold text-lg mt-2 flash-red">
                    ⚠️ TIME RUNNING OUT!
                  </div>
                )}
              </div>
              
              {/* Timer Controls */}
              <div className="grid grid-cols-1 gap-4">
                {breakTimeRemaining > 0 ? (
                  <div className="grid grid-cols-2 gap-4">
                    <button
                      onClick={() => setBreakTimer(timerRunning ? stopBreak : startBreak)}
                      className={`
                        p-4 rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg
                        ${timerRunning 
                          ? 'bg-red-500 hover:bg-red-600 text-white' 
                          : 'bg-green-500 hover:bg-green-600 text-white'
                        }
                      `}
                    >
                      {timerRunning ? '⏹️ Stop Timer' : '▶️ Start Timer'}
                    </button>
                    <button
                      onClick={startNextGame}
                      className="p-4 bg-blue-500 hover:bg-blue-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                    >
                      ⏭️ Skip Break
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={startNextGame}
                    className="p-6 bg-green-500 hover:bg-green-600 text-white rounded-xl font-semibold text-xl transition-all duration-300 transform hover:scale-105 shadow-lg"
                  >
                    🏁 Start Game {gameNumber + 1}
                  </button>
                )}
              </div>
              
              <div className="text-center mt-6">
                <p className="text-sm text-gray-500">
                  🏆 {gameWinner} will serve first in the next game
                </p>
              </div>
            </div>
          ) : phase === 'choose-start-side' ? (
            /* Side Selection for New Game Start */
            <div className="bg-white rounded-2xl shadow-lg p-8">
              <div className="text-center mb-6">
                <h3 className="text-xl font-semibold text-gray-900 mb-2">Choose Starting Side</h3>
                <p className="text-lg text-gray-600 mb-2">
                  Game {gameNumber} - {currentServer} to serve first
                </p>
                <p className="text-md text-gray-500">
                  Which side does {currentServer} want to serve from?
                </p>
              </div>
              
              <div className="grid grid-cols-2 gap-4">
                <button
                  onClick={() => handleSideSelection('left')}
                  className="p-6 bg-green-500 hover:bg-green-600 text-white rounded-xl font-semibold text-xl transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  Left Side
                </button>
                <button
                  onClick={() => handleSideSelection('right')}
                  className="p-6 bg-green-500 hover:bg-green-600 text-white rounded-xl font-semibold text-xl transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  Right Side
                </button>
              </div>
              
              <div className="text-center mt-6">
                <p className="text-sm text-gray-500">
                  Winner of the previous game can choose their starting serving side
                </p>
              </div>
            </div>
          ) : phase === 'choose-side' ? (
            /* Side Selection after Handout */
            <div className="bg-white rounded-2xl shadow-lg p-8">
              <div className="text-center mb-6">
                <h3 className="text-xl font-semibold text-gray-900 mb-2">Choose Serving Side</h3>
                <p className="text-lg text-gray-600">
                  {state.nextServer} can serve from which side?
                </p>
              </div>
              
              <div className="grid grid-cols-2 gap-4">
                <button
                  onClick={() => handleSideSelection('left')}
                  className="p-6 bg-blue-500 hover:bg-blue-600 text-white rounded-xl font-semibold text-xl transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  Left Side
                </button>
                <button
                  onClick={() => handleSideSelection('right')}
                  className="p-6 bg-blue-500 hover:bg-blue-600 text-white rounded-xl font-semibold text-xl transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  Right Side
                </button>
              </div>
              
              <div className="text-center mt-4">
                <p className="text-sm text-gray-500">
                  The new server can choose their preferred serving side
                </p>
              </div>
            </div>
          ) : (
            /* Normal Scoring Buttons */
            <>
              <div className="grid grid-cols-2 gap-4">
                <button
                  onClick={() => handlePlayerScore(player1)}
                  className="p-6 bg-blue-500 hover:bg-blue-600 text-white rounded-xl font-semibold text-xl transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  {player1} Scores
                </button>
                <button
                  onClick={() => handlePlayerScore(player2)}
                  className="p-6 bg-green-500 hover:bg-green-600 text-white rounded-xl font-semibold text-xl transition-all duration-300 transform hover:scale-105 shadow-lg"
                >
                  {player2} Scores
                </button>
              </div>
              
              {/* Let/Stroke/No Let Button */}
              <button
                onClick={handleFoulCall}
                className="p-4 bg-orange-500 hover:bg-orange-600 text-white rounded-xl font-semibold transition-all duration-300 shadow-lg"
              >
                🟡 Call for Let / Stroke / No Let
              </button>
            </>
          )}
        </div>

        {/* Undo */}
        <button
          onClick={handleUndo}
          disabled={!lastEvent}
          className="w-full p-4 mb-6 bg-white border-2 border-gray-300 text-gray-700 rounded-xl font-semibold transition-colors hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed break-words"
        >
          ↩️ Undo{lastEvent && <span className="font-normal text-gray-500"> {lastEvent}</span>}
        </button>

        {/* Game Rules Info */}
        <div className="text-center text-sm text-gray-500">
          <p>{tieBreakRule(tieBreak)}</p>
        </div>
      </div>

      {/* Fault Decision Modal */}
      {showFaultModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6">
            {faultStep === 'decision' ? (
              <>
                <div className="text-center mb-6">
                  <h3 className="text-2xl font-bold text-gray-900 mb-2">Referee Decision</h3>
                  <p className="text-gray-600">What is your call for this interference?</p>
                </div>
                
                <div className="space-y-4">
                  <button
                    onClick={() => handleFaultDecision('let')}
                    className="w-full p-4 bg-blue-500 hover:bg-blue-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                  >
                    🔄 LET
                    <div className="text-sm font-normal mt-1">Replay the point</div>
                  </button>
                  
                  <button
                    onClick={() => handleFaultDecision('stroke')}
                    className="w-full p-4 bg-green-500 hover:bg-green-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                  >
                    ⚡ STROKE
                    <div className="text-sm font-normal mt-1">Award point to interfered player</div>
                  </button>
                  
                  <button
                    onClick={() => handleFaultDecision('no-let')}
                    className="w-full p-4 bg-red-500 hover:bg-red-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                  >
                    ❌ NO LET
                    <div className="text-sm font-normal mt-1">The player who asked loses the rally</div>
                  </button>
                </div>
                
                <button
                  onClick={() => setShowFaultModal(false)}
                  className="w-full mt-4 p-3 bg-gray-500 hover:bg-gray-600 text-white rounded-lg font-medium transition-colors"
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <div className="text-center mb-6">
                  <h3 className="text-2xl font-bold text-gray-900 mb-2">
                    {selectedFaultType === 'stroke' ? 'STROKE DECISION' : 'NO LET DECISION'}
                  </h3>
                  <p className="text-gray-600">
                    {selectedFaultType === 'stroke' 
                      ? 'Who was interfered with and gets the point?' 
                      : 'Who asked for the let? The other player gets the point.'
                    }
                  </p>
                </div>
                
                <div className="space-y-4">
                  <button
                    onClick={() => handleFaultPlayerSelection(player1)}
                    className="w-full p-4 bg-blue-500 hover:bg-blue-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                  >
                    {player1}
                    <div className="text-sm font-normal mt-1">
                      {selectedFaultType === 'stroke' ? `Award point to ${player1}` : `Asked for the let, point to ${player2}`}
                    </div>
                  </button>
                  
                  <button
                    onClick={() => handleFaultPlayerSelection(player2)}
                    className="w-full p-4 bg-green-500 hover:bg-green-600 text-white rounded-xl font-semibold text-lg transition-all duration-300 transform hover:scale-105 shadow-lg"
                  >
                    {player2}
                    <div className="text-sm font-normal mt-1">
                      {selectedFaultType === 'stroke' ? `Award point to ${player2}` : `Asked for the let, point to ${player1}`}
                    </div>
                  </button>
                </div>
                
                <button
                  onClick={() => setFaultStep('decision')}
                  className="w-full mt-4 p-3 bg-gray-500 hover:bg-gray-600 text-white rounded-lg font-medium transition-colors"
                >
                  ← Back
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function GamePage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <GamePageContent />
    </Suspense>
  );
} 