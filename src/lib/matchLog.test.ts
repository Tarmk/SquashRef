import { describe, expect, it } from 'vitest';
import { addEvent, describeLastEvent, noLetWinner, parseMatchLog, replay, undo, type MatchEvent, type MatchLog } from './matchLog';

const T0 = 1_800_000_000_000;
const empty: MatchLog = {
  setup: { player1: 'Ana', player2: 'Ben', format: 'best-of-3', tieBreak: 'win-by-two', firstServer: 'Ana', startedAt: T0 },
  events: [],
};

/** Events without a time get one second each. */
type Step = MatchEvent extends infer E ? (E extends MatchEvent ? Omit<E, 'at'> : never) : never;
function play(log: MatchLog, ...steps: Step[]): MatchLog {
  return steps.reduce<MatchLog>(
    (current, step) => addEvent(current, { ...step, at: T0 + (current.events.length + 1) * 1000 } as MatchEvent),
    log,
  );
}
const point = (winner: string): Step => ({ type: 'rally', winner });
const points = (winner: string, count: number): Step[] => Array.from({ length: count }, () => point(winner));
const left: Step = { type: 'side', side: 'left' };
const next: Step = { type: 'next-game' };

describe('replay', () => {
  it('starts at 0-0 with the chosen server', () => {
    expect(replay(empty)).toMatchObject({ phase: 'rally', gameNumber: 1, score1: 0, score2: 0, server: 'Ana', servingSide: 'left' });
  });

  it('keeps the old server on screen until the new one has picked a side', () => {
    const handout = play(empty, point('Ben'));
    expect(replay(handout)).toMatchObject({ phase: 'choose-side', server: 'Ana', nextServer: 'Ben', score2: 1 });
    expect(replay(play(handout, { type: 'side', side: 'right' }))).toMatchObject({
      phase: 'rally', server: 'Ben', nextServer: null, servingSide: 'right',
    });
  });

  it('counts a stroke and a refused let as rallies, and a let as nothing', () => {
    const log = play(
      empty,
      { type: 'let' },
      { type: 'rally', winner: 'Ana', call: 'stroke' },
      { type: 'rally', winner: noLetWinner('Ana', empty.setup), call: 'no-let' },
    );
    const state = replay(log);
    expect([state.score1, state.score2]).toEqual([1, 1]);
    expect(state.points.map((p) => p.faultReason)).toEqual(['LET - point replayed', 'STROKE - point to Ana', 'NO LET - point to Ben']);
    expect(state.points[2].isHandout).toBe(true);
  });

  it('never leaves undefined in a record, which Firestore refuses to save', () => {
    const state = replay(play(empty, { type: 'let' }, ...points('Ana', 11)));
    for (const record of state.games[0].points) expect(Object.values(record)).not.toContain(undefined);
  });

  it('plays a whole match: break, winner serves first, then the result', () => {
    const afterOne = play(empty, point('Ben'), left, ...points('Ben', 10));
    expect(replay(afterOne)).toMatchObject({ phase: 'break', games2: 1, gameWinner: 'Ben', gameNumber: 1, score2: 11 });
    expect(replay(afterOne).games[0]).toMatchObject({ gameNumber: 1, winner: 'Ben', finalScore: '0-11', duration: 12 });

    const gameTwo = play(afterOne, next);
    expect(replay(gameTwo)).toMatchObject({ phase: 'choose-start-side', gameNumber: 2, score1: 0, score2: 0, server: 'Ben' });

    const done = replay(play(gameTwo, left, ...points('Ben', 11)));
    expect(done).toMatchObject({ phase: 'complete', matchWinner: 'Ben', games1: 0, games2: 2 });
    expect(done.games.map((g) => g.gameNumber)).toEqual([1, 2]);
    expect(done.endedAt).toBe(done.games[1].endTime.getTime());
  });

  it('uses the 10-10 rule the match started with', () => {
    const to14All = (log: MatchLog) => {
      let current = log;
      for (let i = 0; i < 14; i++) current = play(current, point('Ana'), left, point('Ben'), left);
      return play(current, point('Ana'));
    };
    expect(replay(to14All(empty)).phase).toBe('choose-side');
    expect(replay(to14All({ ...empty, setup: { ...empty.setup, tieBreak: 'cap-15' } })).phase).toBe('break');
  });
});

describe('addEvent', () => {
  it('ignores what cannot happen now, like a second tap that lands after the game ended', () => {
    const over = play(empty, ...points('Ana', 11));
    expect(play(over, point('Ana'))).toBe(over);
    expect(play(empty, left)).toBe(empty);
    expect(play(empty, next)).toBe(empty);
  });
});

describe('undo', () => {
  it('returns to exactly the state before, at every step of a match', () => {
    const steps: Step[] = [
      point('Ana'), { type: 'let' }, point('Ben'), left, { type: 'rally', winner: 'Ana', call: 'stroke' }, left,
      ...points('Ana', 9), next, left, ...points('Ana', 11),
    ];
    let log = empty;
    for (const step of steps) {
      const before = replay(log);
      const after = play(log, step);
      expect(after.events).toHaveLength(log.events.length + 1);
      expect(replay(undo(after))).toEqual(before);
      log = after;
    }
    expect(replay(log).phase).toBe('complete');
  });

  it('takes back the rally that won a game or the match', () => {
    const game = undo(play(empty, ...points('Ana', 11)));
    expect(replay(game)).toMatchObject({ phase: 'rally', score1: 10, games1: 0, games: [], gameWinner: null });
    const match = undo(play(empty, ...points('Ana', 11), next, left, ...points('Ana', 11)));
    expect(replay(match)).toMatchObject({ phase: 'rally', score1: 10, games1: 1, matchWinner: null, endedAt: null });
  });

  it('does nothing at the start', () => {
    expect(undo(empty)).toBe(empty);
    expect(describeLastEvent(empty)).toBeNull();
  });

  it('says what will be undone', () => {
    expect(describeLastEvent(play(empty, point('Ben')))).toBe('point to Ben');
    expect(describeLastEvent(play(empty, point('Ben'), left))).toBe('left side');
    expect(describeLastEvent(play(empty, { type: 'rally', winner: 'Ana', call: 'no-let' }))).toBe('no let, point to Ana');
  });
});

describe('parseMatchLog', () => {
  it('reads back what was stored', () => {
    const log = play(empty, point('Ben'), left, { type: 'let' }, { type: 'rally', winner: 'Ana', call: 'stroke' });
    expect(parseMatchLog(JSON.parse(JSON.stringify(log)))).toEqual(log);
  });

  it('rejects damaged or impossible logs', () => {
    const at = T0;
    const bad: unknown[] = [
      null,
      'text',
      {},
      { ...empty, setup: { ...empty.setup, format: 'best-of-7' } },
      { ...empty, setup: { ...empty.setup, firstServer: 'Cat' } },
      { ...empty, events: [{ type: 'rally', winner: 'Cat', at }] },
      { ...empty, events: [{ type: 'rally', winner: 'Ana' }] },
      { ...empty, events: [{ type: 'next-game', at }] },
      { ...empty, events: [{ type: 'dance', at }] },
    ];
    for (const value of bad) expect(parseMatchLog(value)).toBeNull();
  });
});
