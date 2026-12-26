import { describe, expect, it } from 'vitest';
import { NEW_BREAK, breakRemainingMs, parseBreakTimer, startBreak, stopBreak } from './breakTimer';

describe('break timer', () => {
  it('counts down from when it was started, however long the page was away', () => {
    const running = startBreak(NEW_BREAK, 1000);
    expect(breakRemainingMs(NEW_BREAK, 99_000)).toBe(60_000);
    expect(breakRemainingMs(running, 21_000)).toBe(40_000);
    expect(breakRemainingMs(running, 500_000)).toBe(0);
  });

  it('keeps the time left when stopped and started again', () => {
    const stopped = stopBreak(startBreak(NEW_BREAK, 0), 20_000);
    expect(breakRemainingMs(stopped, 90_000)).toBe(40_000);
    expect(breakRemainingMs(startBreak(stopped, 100_000), 110_000)).toBe(30_000);
  });

  it('falls back to a full break if the stored value is damaged', () => {
    expect(parseBreakTimer({ remainingMs: 5000, startedAt: 12 })).toEqual({ remainingMs: 5000, startedAt: 12 });
    for (const bad of [undefined, null, {}, { remainingMs: -1, startedAt: null }, { remainingMs: 'x', startedAt: 1 }]) {
      expect(parseBreakTimer(bad)).toEqual(NEW_BREAK);
    }
  });
});
