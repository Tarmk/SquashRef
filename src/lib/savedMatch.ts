import { NEW_BREAK, parseBreakTimer, type BreakTimer } from './breakTimer';
import { parseMatchLog, replay, type MatchLog, type MatchState } from './matchLog';

/**
 * The match being scored, kept on this device after every tap so that a reload,
 * a closed tab or a phone that ran out of memory does not lose it. Works the same
 * for guests and signed-in referees.
 */
export interface SavedMatch {
  id: string;
  log: MatchLog;
  breakTimer: BreakTimer;
  /** The copy in the referee's account, if they are signed in. */
  cloud: { userId: string; matchId: string } | null;
  savedAt: number;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

const PREFIX = 'squashref.match.';
/** Old matches are cleared after this long. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The home page only offers to continue a match touched this recently. */
const OFFER_MS = 24 * 60 * 60 * 1000;

// Storage can be missing or blocked (private windows, blocked site data): scoring still works without it.
function browserStore(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function newMatchId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function parse(id: string, text: string | null): SavedMatch | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    const log = parseMatchLog(value?.log);
    if (!log || typeof value.savedAt !== 'number') return null;
    const cloud = value.cloud;
    return {
      id,
      log,
      breakTimer: parseBreakTimer(value.breakTimer),
      cloud:
        typeof cloud?.userId === 'string' && typeof cloud?.matchId === 'string'
          ? { userId: cloud.userId, matchId: cloud.matchId }
          : null,
      savedAt: value.savedAt,
    };
  } catch {
    return null;
  }
}

function all(store: Store): SavedMatch[] {
  const ids: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith(PREFIX)) ids.push(key.slice(PREFIX.length));
  }
  return ids.map((id) => parse(id, store.getItem(PREFIX + id))).filter((match) => match !== null);
}

export function loadMatch(id: string, store = browserStore()): SavedMatch | null {
  try {
    return store ? parse(id, store.getItem(PREFIX + id)) : null;
  } catch {
    return null;
  }
}

/** Returns false if this device would not store it. */
export function saveMatch(match: SavedMatch, store = browserStore()): boolean {
  if (!store) return false;
  const { id, ...rest } = match;
  try {
    for (const old of all(store)) {
      if (old.id !== id && match.savedAt - old.savedAt > KEEP_MS) store.removeItem(PREFIX + old.id);
    }
    store.setItem(PREFIX + id, JSON.stringify(rest));
    return true;
  } catch {
    return false;
  }
}

/** The newest match on this device, if it is recent and not finished. */
export function matchToContinue(
  now = Date.now(),
  store = browserStore(),
): { match: SavedMatch; state: MatchState } | null {
  try {
    const newest = store && all(store).sort((a, b) => b.savedAt - a.savedAt)[0];
    if (!newest || now - newest.savedAt > OFFER_MS) return null;
    const state = replay(newest.log);
    return state.phase === 'complete' ? null : { match: newest, state };
  } catch {
    return null;
  }
}

/** The scoring page for a match. The names are only there to make the address readable. */
export function matchUrl(id: string, log: MatchLog): string {
  const { player1, player2, format, firstServer } = log.setup;
  return `/game?${new URLSearchParams({ match: id, format, player1, player2, server: firstServer })}`;
}

/**
 * Get a match from the referee's account ready to continue on this device, and
 * return its address. The copy on this device wins if it is newer, because the
 * account is only updated every 30 seconds. Null if it cannot be continued:
 * matches saved before the log existed only kept finished games.
 */
export function prepareResume(
  cloudMatch: { id: string; userId: string; log?: unknown; logSavedAt?: number },
  store = browserStore(),
): string | null {
  let local: SavedMatch | undefined;
  try {
    local = store
      ? all(store)
          .filter((m) => m.cloud?.matchId === cloudMatch.id && m.cloud.userId === cloudMatch.userId)
          .sort((a, b) => b.savedAt - a.savedAt)[0]
      : undefined;
  } catch {
    // Unreadable storage: use the account's copy.
  }
  const savedAt = cloudMatch.logSavedAt ?? 0;
  if (local && local.savedAt >= savedAt) return matchUrl(local.id, local.log);

  const log = parseMatchLog(cloudMatch.log);
  if (!log) return local ? matchUrl(local.id, local.log) : null;
  const match: SavedMatch = {
    id: local?.id ?? newMatchId(),
    log,
    breakTimer: NEW_BREAK,
    cloud: { userId: cloudMatch.userId, matchId: cloudMatch.id },
    savedAt,
  };
  return saveMatch(match, store) ? matchUrl(match.id, log) : null;
}
