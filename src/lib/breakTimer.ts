/**
 * The break countdown. It stores when it was started rather than counting ticks,
 * so it stays right when the phone sleeps or the page is reloaded.
 */
export interface BreakTimer {
  /** Time left when it was last started or stopped. */
  remainingMs: number;
  /** When it was started, or null while stopped. */
  startedAt: number | null;
}

export const BREAK_MS = 60_000;
export const NEW_BREAK: BreakTimer = { remainingMs: BREAK_MS, startedAt: null };

export function breakRemainingMs(timer: BreakTimer, now: number): number {
  const elapsed = timer.startedAt === null ? 0 : Math.max(0, now - timer.startedAt);
  return Math.max(0, timer.remainingMs - elapsed);
}

export function startBreak(timer: BreakTimer, now: number): BreakTimer {
  return timer.startedAt === null ? { ...timer, startedAt: now } : timer;
}

export function stopBreak(timer: BreakTimer, now: number): BreakTimer {
  return { remainingMs: breakRemainingMs(timer, now), startedAt: null };
}

export function parseBreakTimer(value: unknown): BreakTimer {
  const { remainingMs, startedAt } = (value ?? {}) as Partial<BreakTimer>;
  const validRemaining = typeof remainingMs === 'number' && remainingMs >= 0 && remainingMs <= BREAK_MS;
  const validStart = startedAt === null || (typeof startedAt === 'number' && Number.isFinite(startedAt));
  return validRemaining && validStart ? { remainingMs, startedAt } : NEW_BREAK;
}
