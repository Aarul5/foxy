// Foxy Agent — clock abstraction.
//
// The scheduler depends on this interface rather than global setTimeout/Date so
// its timing logic is deterministically testable (inject a manual clock and
// advance time). Production uses SystemClock (real timers).

export type TimerHandle = unknown;

export interface Clock {
  /** Current time, epoch milliseconds. */
  now(): number;
  /** Schedule fn after delayMs; returns a handle for cancellation. */
  setTimer(fn: () => void, delayMs: number): TimerHandle;
  /** Cancel a previously scheduled timer. */
  clearTimer(handle: TimerHandle): void;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
  setTimer(fn: () => void, delayMs: number): TimerHandle {
    return setTimeout(fn, Math.max(0, delayMs));
  }
  clearTimer(handle: TimerHandle): void {
    if (handle != null) clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}
