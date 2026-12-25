'use client';

import { useCallback, useEffect, useRef } from 'react';
import { useAuth } from '../src/contexts/AuthContext';
import { saveNewMatch, saveProgress, completeMatch, isLocalMatchId } from '../src/lib/matchService';
import { isFirebaseConfigured } from '../src/lib/firebase';
import { secondsBetween, type MatchState } from '../src/lib/matchLog';
import type { SavedMatch } from '../src/lib/savedMatch';

interface UseMatchPersistenceParams {
  /** The match on this device, or null while it is being read. */
  saved: SavedMatch | null;
  state: MatchState | null;
  /** Called with the id of the match's copy in the account once it exists. */
  onCreated: (cloud: NonNullable<SavedMatch['cloud']>) => void;
}

/** Keeps a copy of the match in the signed-in referee's account. */
export function useMatchPersistence(params: UseMatchPersistenceParams) {
  const { currentUser } = useAuth();
  // The latest values, so the effects below only run when they should instead of
  // writing to Firestore on every tap or timer tick.
  const latest = useRef(params);
  useEffect(() => {
    latest.current = params;
  });

  const enabled = !!currentUser && isFirebaseConfigured();
  const userId = currentUser?.uid;
  const { saved, state } = params;
  const loaded = saved !== null;
  const matchId = saved?.cloud && saved.cloud.userId === userId ? saved.cloud.matchId : null;

  // Create the match document once per signed-in user. After a reload the id is
  // already known, so the same document carries on.
  const creatingFor = useRef<string | null>(null);
  useEffect(() => {
    const { saved, state, onCreated } = latest.current;
    if (!enabled || !userId || !loaded || matchId || !saved || !state || creatingFor.current === userId) return;
    creatingFor.current = userId;
    const { setup } = saved.log;
    saveNewMatch({
      userId,
      player1: setup.player1,
      player2: setup.player2,
      matchFormat: setup.format,
      tieBreak: setup.tieBreak,
      matchStartTime: new Date(setup.startedAt),
      gameHistory: [],
      isComplete: false,
      totalDuration: 0,
    })
      .then((id) => {
        if (!isLocalMatchId(id)) onCreated({ userId, matchId: id });
      })
      .catch((error) => console.error('Error creating match:', error));
  }, [enabled, userId, loaded, matchId]);

  const save = useCallback(async () => {
    const { saved, state } = latest.current;
    if (!enabled || !matchId || !saved || !state) return;
    const totalDuration = secondsBetween(saved.log.setup.startedAt, state.endedAt ?? Date.now());
    if (state.phase === 'complete') {
      await completeMatch(matchId, state.games, state.matchWinner ?? '', totalDuration);
      return;
    }
    await saveProgress(matchId, {
      gameHistory: state.games,
      currentGameState: {
        gameNumber: state.gameNumber,
        player1Score: state.score1,
        player2Score: state.score2,
        player1Games: state.games1,
        player2Games: state.games2,
        currentServer: state.server,
        lastServingSide: state.servingSide,
        currentGamePoints: state.points,
      },
      totalDuration,
      log: saved.log,
      logSavedAt: saved.savedAt,
    });
  }, [enabled, matchId]);

  // Save every 30 seconds while the match is running...
  const complete = state?.phase === 'complete';
  useEffect(() => {
    if (complete) return;
    const interval = setInterval(save, 30_000);
    return () => clearInterval(interval);
  }, [complete, save]);

  // ...and straight away when a game or the match finishes, or when that is undone.
  const gamesPlayed = state?.games.length ?? 0;
  useEffect(() => {
    save();
  }, [gamesPlayed, complete, save]);

  return { matchId, isUserLoggedIn: enabled };
}
