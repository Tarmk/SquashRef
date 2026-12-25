import {
  gamesToWin,
  isTieBreak,
  otherSide,
  opponentOf,
  playRally,
  type MatchFormat,
  type Side,
  type TieBreak,
} from './scoring';

/**
 * A match is stored as what the referee did, in order: the setup plus a list of
 * events. The score, server, side and transcript are all worked out by replaying
 * that list, so undo is "drop the last event" and a reloaded page ends up exactly
 * where it was.
 */

export interface MatchSetup {
  player1: string;
  player2: string;
  format: MatchFormat;
  tieBreak: TieBreak;
  firstServer: string;
  /** Milliseconds since 1970, like every other time in the log. */
  startedAt: number;
}

export type MatchEvent =
  /** A rally won by `winner`, either played out or given by a stroke or a refused let. */
  | { type: 'rally'; winner: string; call?: 'stroke' | 'no-let'; at: number }
  /** A let: the rally is replayed, nothing changes. */
  | { type: 'let'; at: number }
  /** The server chose a side, after a hand-out or at the start of a game. */
  | { type: 'side'; side: Side; at: number }
  | { type: 'next-game'; at: number };

export interface MatchLog {
  setup: MatchSetup;
  events: MatchEvent[];
}

/** One line of the transcript. These are the field names saved matches already use. */
export interface PointRecord {
  scorer: string;
  score: string;
  isHandout: boolean;
  servingSide: Side;
  server: string;
  isFault?: boolean;
  faultType?: 'let' | 'stroke' | 'no-let';
  faultAgainst?: string;
  faultReason?: string;
}

export interface GameRecord {
  gameNumber: number;
  points: PointRecord[];
  winner: string;
  finalScore: string;
  /** Seconds. */
  duration: number;
  startTime: Date;
  endTime: Date;
}

export type MatchPhase =
  | 'rally'
  /** Hand-out: the new server picks a side. */
  | 'choose-side'
  | 'break'
  /** New game: the server picks a side. */
  | 'choose-start-side'
  | 'complete';

export interface MatchState {
  phase: MatchPhase;
  gameNumber: number;
  score1: number;
  score2: number;
  games1: number;
  games2: number;
  /** Who serves the next rally. After a hand-out this only changes once they have picked a side. */
  server: string;
  servingSide: Side;
  /** The player who is choosing a side after a hand-out. */
  nextServer: string | null;
  points: PointRecord[];
  games: GameRecord[];
  /** Winner of the game that just ended, during the break. */
  gameWinner: string | null;
  matchWinner: string | null;
  gameStartedAt: number;
  endedAt: number | null;
}

export function initialState(setup: MatchSetup): MatchState {
  return {
    phase: 'rally',
    gameNumber: 1,
    score1: 0,
    score2: 0,
    games1: 0,
    games2: 0,
    server: setup.firstServer,
    servingSide: 'left',
    nextServer: null,
    points: [],
    games: [],
    gameWinner: null,
    matchWinner: null,
    gameStartedAt: setup.startedAt,
    endedAt: null,
  };
}

/** Apply one event. Returns null if it cannot happen now, e.g. a point during the break. */
export function applyEvent(setup: MatchSetup, state: MatchState, event: MatchEvent): MatchState | null {
  switch (event.type) {
    case 'rally':
      return state.phase === 'rally' ? applyRally(setup, state, event) : null;

    case 'let': {
      if (state.phase !== 'rally') return null;
      const point: PointRecord = {
        scorer: state.server,
        score: `${state.score1}-${state.score2}`,
        isHandout: false,
        servingSide: state.servingSide,
        server: state.server,
        isFault: true,
        faultType: 'let',
        faultReason: 'LET - point replayed',
      };
      return { ...state, points: [...state.points, point] };
    }

    case 'side':
      if (state.phase === 'choose-side' && state.nextServer) {
        return { ...state, phase: 'rally', server: state.nextServer, nextServer: null, servingSide: event.side };
      }
      if (state.phase === 'choose-start-side') {
        return { ...state, phase: 'rally', servingSide: event.side };
      }
      return null;

    case 'next-game':
      if (state.phase !== 'break' || !state.gameWinner) return null;
      return {
        ...state,
        phase: 'choose-start-side',
        gameNumber: state.gameNumber + 1,
        score1: 0,
        score2: 0,
        points: [],
        // The winner of a game serves first in the next one.
        server: state.gameWinner,
        gameWinner: null,
        gameStartedAt: event.at,
      };
  }
}

function applyRally(
  setup: MatchSetup,
  state: MatchState,
  event: Extract<MatchEvent, { type: 'rally' }>,
): MatchState {
  const { player1, player2 } = setup;
  const outcome = playRally(
    { player1, player2, server: state.server, servingSide: state.servingSide, score1: state.score1, score2: state.score2 },
    event.winner,
    setup.tieBreak,
  );
  const point: PointRecord = {
    scorer: event.winner,
    score: `${outcome.score1}-${outcome.score2}`,
    isHandout: outcome.handout,
    servingSide: state.servingSide,
    server: state.server,
    ...(event.call && {
      isFault: true,
      faultType: event.call,
      faultAgainst: event.winner,
      faultReason: `${event.call === 'stroke' ? 'STROKE' : 'NO LET'} - point to ${event.winner}`,
    }),
  };
  const next: MatchState = {
    ...state,
    score1: outcome.score1,
    score2: outcome.score2,
    points: [...state.points, point],
  };

  if (outcome.gameWon) {
    const games1 = state.games1 + (event.winner === player1 ? 1 : 0);
    const games2 = state.games2 + (event.winner === player2 ? 1 : 0);
    const matchWon = Math.max(games1, games2) >= gamesToWin(setup.format);
    const game: GameRecord = {
      gameNumber: state.gameNumber,
      points: next.points,
      winner: event.winner,
      finalScore: point.score,
      duration: secondsBetween(state.gameStartedAt, event.at),
      startTime: new Date(state.gameStartedAt),
      endTime: new Date(event.at),
    };
    return {
      ...next,
      phase: matchWon ? 'complete' : 'break',
      games1,
      games2,
      games: [...state.games, game],
      points: [],
      gameWinner: matchWon ? null : event.winner,
      matchWinner: matchWon ? event.winner : null,
      endedAt: matchWon ? event.at : null,
    };
  }
  if (outcome.handout) return { ...next, phase: 'choose-side', nextServer: event.winner };
  return { ...next, servingSide: outcome.servingSide ?? otherSide(state.servingSide) };
}

/** Where the match stands after everything in the log. Throws if the log makes no sense. */
export function replay(log: MatchLog): MatchState {
  return log.events.reduce((state, event) => {
    const next = applyEvent(log.setup, state, event);
    if (!next) throw new Error(`Event "${event.type}" cannot happen during "${state.phase}"`);
    return next;
  }, initialState(log.setup));
}

/** Add an event, or return the same log if it is not possible now (say, a double tap on a button). */
export function addEvent(log: MatchLog, event: MatchEvent): MatchLog {
  return applyEvent(log.setup, replay(log), event) ? { ...log, events: [...log.events, event] } : log;
}

/** Take back the last thing the referee did. */
export function undo(log: MatchLog): MatchLog {
  return log.events.length ? { ...log, events: log.events.slice(0, -1) } : log;
}

/** What the last event was, in words, for the undo button. Null when there is nothing to undo. */
export function describeLastEvent(log: MatchLog): string | null {
  const event = log.events.at(-1);
  if (!event) return null;
  switch (event.type) {
    case 'rally':
      if (event.call === 'stroke') return `stroke to ${event.winner}`;
      if (event.call === 'no-let') return `no let, point to ${event.winner}`;
      return `point to ${event.winner}`;
    case 'let':
      return 'let';
    case 'side':
      return `${event.side} side`;
    case 'next-game':
      return 'start of the game';
  }
}

/** A refused let costs the player who asked for it the rally. */
export function noLetWinner(asker: string, setup: MatchSetup): string {
  return opponentOf(asker, setup.player1, setup.player2);
}

export function secondsBetween(from: number, to: number): number {
  return Math.max(0, Math.floor((to - from) / 1000));
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isSide = (value: unknown): value is Side => value === 'left' || value === 'right';

function parseEvent(value: unknown): MatchEvent | null {
  if (!isObject(value) || !isTime(value.at)) return null;
  const at = value.at;
  switch (value.type) {
    case 'rally': {
      if (typeof value.winner !== 'string') return null;
      if (value.call === undefined) return { type: 'rally', winner: value.winner, at };
      if (value.call !== 'stroke' && value.call !== 'no-let') return null;
      return { type: 'rally', winner: value.winner, call: value.call, at };
    }
    case 'let':
    case 'next-game':
      return { type: value.type, at };
    case 'side':
      return isSide(value.side) ? { type: 'side', side: value.side, at } : null;
    default:
      return null;
  }
}

/** Read a log back from storage. Anything damaged or impossible gives null rather than a wrong score. */
export function parseMatchLog(value: unknown): MatchLog | null {
  if (!isObject(value) || !isObject(value.setup) || !Array.isArray(value.events)) return null;
  const { player1, player2, format, tieBreak, firstServer, startedAt } = value.setup;
  if (typeof player1 !== 'string' || typeof player2 !== 'string') return null;
  if (format !== 'best-of-3' && format !== 'best-of-5') return null;
  if (!isTieBreak(tieBreak) || !isTime(startedAt)) return null;
  if (firstServer !== player1 && firstServer !== player2) return null;

  const events = value.events.map(parseEvent);
  if (events.some((event) => event === null)) return null;
  const log: MatchLog = {
    setup: { player1, player2, format, tieBreak, firstServer, startedAt },
    events: events as MatchEvent[],
  };
  try {
    replay(log);
    return log;
  } catch {
    return null;
  }
}
