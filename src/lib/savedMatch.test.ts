import { beforeEach, describe, expect, it } from 'vitest';
import { NEW_BREAK } from './breakTimer';
import type { MatchEvent, MatchLog } from './matchLog';
import { loadMatch, matchToContinue, matchUrl, prepareResume, saveMatch, type SavedMatch } from './savedMatch';

const HOUR = 60 * 60 * 1000;
const T0 = 1_800_000_000_000;

function memoryStore() {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

const logWith = (rallies: number): MatchLog => ({
  setup: { player1: 'Ana', player2: "O'Brien & Co", format: 'best-of-3', tieBreak: 'cap-15', firstServer: 'Ana', startedAt: T0 },
  events: Array.from({ length: rallies }, (): MatchEvent => ({ type: 'rally', winner: 'Ana', at: T0 })),
});
const match = (id: string, savedAt = T0, extra: Partial<SavedMatch> = {}): SavedMatch => ({
  id, log: logWith(3), breakTimer: NEW_BREAK, cloud: null, savedAt, ...extra,
});

let store: ReturnType<typeof memoryStore>;
beforeEach(() => {
  store = memoryStore();
});

describe('saving on this device', () => {
  it('gives back the same match', () => {
    const saved = match('a', T0, {
      breakTimer: { remainingMs: 40_000, startedAt: T0 },
      cloud: { userId: 'u1', matchId: 'm1' },
    });
    expect(saveMatch(saved, store)).toBe(true);
    expect(loadMatch('a', store)).toEqual(saved);
    expect(loadMatch('b', store)).toBeNull();
  });

  it('treats damaged data as no match', () => {
    store.setItem('squashref.match.a', '{"log":');
    store.setItem('squashref.match.b', '{"log":{},"savedAt":1}');
    expect(loadMatch('a', store)).toBeNull();
    expect(loadMatch('b', store)).toBeNull();
    expect(matchToContinue(T0, store)).toBeNull();
  });

  it('says so when storage is full or blocked', () => {
    const full = { ...memoryStore(), length: 0, setItem: () => { throw new Error('QuotaExceededError'); } };
    expect(saveMatch(match('a'), full)).toBe(false);
    expect(saveMatch(match('a'), null)).toBe(false);
  });

  it('clears matches older than a week and leaves other data alone', () => {
    store.setItem('squashref.tieBreak', 'cap-15');
    saveMatch(match('old', T0 - 8 * 24 * HOUR), store);
    saveMatch(match('recent', T0 - 2 * 24 * HOUR), store);
    saveMatch(match('now'), store);
    expect(loadMatch('old', store)).toBeNull();
    expect(loadMatch('recent', store)).not.toBeNull();
    expect(store.getItem('squashref.tieBreak')).toBe('cap-15');
  });
});

describe('offering to continue', () => {
  it('offers the newest unfinished match from the last day', () => {
    saveMatch(match('older', T0 - HOUR), store);
    saveMatch(match('newer'), store);
    expect(matchToContinue(T0 + HOUR, store)?.match.id).toBe('newer');
    expect(matchToContinue(T0 + HOUR, store)?.state.score1).toBe(3);
    expect(matchToContinue(T0 + 25 * HOUR, store)).toBeNull();
  });

  it('does not offer a finished match', () => {
    const log = logWith(11);
    log.events.push({ type: 'next-game', at: T0 }, { type: 'side', side: 'left', at: T0 }, ...logWith(11).events);
    saveMatch(match('done', T0, { log }), store);
    expect(matchToContinue(T0, store)).toBeNull();
  });
});

describe('continuing from the account', () => {
  const cloud = { userId: 'u1', matchId: 'm1' };
  const cloudMatch = { id: 'm1', userId: 'u1', log: logWith(5) as unknown, logSavedAt: T0 };

  it('uses the account copy on a new device', () => {
    const url = prepareResume(cloudMatch, store)!;
    const id = new URL(url, 'https://x.test').searchParams.get('match')!;
    expect(loadMatch(id, store)).toMatchObject({ cloud, log: { events: { length: 5 } } });
  });

  it('keeps the copy on this device if it is newer, and replaces it if it is older', () => {
    saveMatch(match('mine', T0 + 1, { cloud }), store);
    expect(prepareResume(cloudMatch, store)).toContain('match=mine');
    expect(loadMatch('mine', store)?.log.events).toHaveLength(3);

    expect(prepareResume({ ...cloudMatch, logSavedAt: T0 + 2 }, store)).toContain('match=mine');
    expect(loadMatch('mine', store)?.log.events).toHaveLength(5);
  });

  it("does not use another person's copy", () => {
    saveMatch(match('theirs', T0 + 1, { cloud: { userId: 'u2', matchId: 'm1' } }), store);
    expect(prepareResume(cloudMatch, store)).not.toContain('match=theirs');
  });

  it('cannot continue a match saved before the log existed', () => {
    expect(prepareResume({ id: 'm1', userId: 'u1' }, store)).toBeNull();
  });
});

it('puts names safely into the address', () => {
  const params = new URL(matchUrl('a', logWith(0)), 'https://x.test').searchParams;
  expect(params.get('player2')).toBe("O'Brien & Co");
  expect(params.get('match')).toBe('a');
});
