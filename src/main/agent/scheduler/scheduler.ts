// Foxy Agent — in-process scheduler / agent-loop engine.
//
// Owns a registry of jobs and fires them via an injected Clock. Supports the
// three trigger shapes the agent loop needs:
//   - interval : every N ms (e.g. poll Slack/calendar)            -> repeats
//   - once     : at an absolute time (e.g. T-10 meeting prep)      -> one-shot
//   - daily    : at a local HH:MM (e.g. EOD digest)               -> repeats
//
// Guarantees:
//   - No side effects until start(); constructing/registering schedules nothing.
//   - Overlap-safe: a job never runs concurrently with itself; ticks that land
//     while a run is in flight are skipped (counted), then cadence resumes.
//   - Error-isolated: a throwing handler never stops the loop or other jobs.
//   - At most one pending timer per job (no pile-up under slow handlers).

import { Clock, SystemClock, TimerHandle } from "./clock";

export interface JobContext {
  jobId: string;
  /** The time this run was scheduled for, epoch ms. */
  scheduledFor: number;
  /** The time the handler actually fired, epoch ms. */
  firedAt: number;
  /** True if this is a catch-up run for a 'once' job whose time already passed. */
  missed: boolean;
}

export type JobHandler = (ctx: JobContext) => void | Promise<void>;

interface CommonSpec {
  id: string;
  handler: JobHandler;
}
export interface IntervalJobSpec extends CommonSpec {
  kind: "interval";
  everyMs: number;
  /** Fire once immediately on start, then every everyMs. Default false. */
  runImmediately?: boolean;
}
export interface OnceJobSpec extends CommonSpec {
  kind: "once";
  /** Absolute fire time, epoch ms. */
  at: number;
  /** If the time already passed at registration, fire once immediately. Default false. */
  catchUpIfMissed?: boolean;
}
export interface DailyJobSpec extends CommonSpec {
  kind: "daily";
  /** Local hour 0-23. */
  hour: number;
  /** Local minute 0-59. */
  minute: number;
}
export type JobSpec = IntervalJobSpec | OnceJobSpec | DailyJobSpec;

interface JobState {
  spec: JobSpec;
  timer: TimerHandle | null;
  running: boolean;
  scheduledFor: number;
  pendingMissed: boolean;
  runs: number;
  skipped: number;
  errors: number;
}

export interface JobStats {
  runs: number;
  skipped: number;
  errors: number;
}

export interface SchedulerOptions {
  clock?: Clock;
  /** Called when a job handler throws/rejects. */
  onError?: (jobId: string, err: unknown) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export class Scheduler {
  private readonly clock: Clock;
  private readonly onError?: (jobId: string, err: unknown) => void;
  private readonly jobs = new Map<string, JobState>();
  private started = false;

  constructor(opts: SchedulerOptions = {}) {
    this.clock = opts.clock ?? new SystemClock();
    this.onError = opts.onError;
  }

  /** Register a job. If the scheduler is already started, it is scheduled now. */
  register(spec: JobSpec): void {
    if (this.jobs.has(spec.id)) {
      throw new Error(`[Scheduler] duplicate job id: ${spec.id}`);
    }
    const state: JobState = {
      spec,
      timer: null,
      running: false,
      scheduledFor: 0,
      pendingMissed: false,
      runs: 0,
      skipped: 0,
      errors: 0,
    };
    this.jobs.set(spec.id, state);
    if (this.started) this.scheduleInitial(state);
  }

  unregister(id: string): void {
    const state = this.jobs.get(id);
    if (!state) return;
    if (state.timer != null) this.clock.clearTimer(state.timer);
    this.jobs.delete(id);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const state of this.jobs.values()) this.scheduleInitial(state);
  }

  stop(): void {
    this.started = false;
    for (const state of this.jobs.values()) {
      if (state.timer != null) {
        this.clock.clearTimer(state.timer);
        state.timer = null;
      }
    }
  }

  isStarted(): boolean {
    return this.started;
  }

  has(id: string): boolean {
    return this.jobs.has(id);
  }

  stats(id: string): JobStats | null {
    const s = this.jobs.get(id);
    return s ? { runs: s.runs, skipped: s.skipped, errors: s.errors } : null;
  }

  /** Compute the next local HH:MM occurrence strictly after `from`. */
  private nextDailyAt(hour: number, minute: number, from: number): number {
    const d = new Date(from);
    d.setHours(hour, minute, 0, 0);
    let t = d.getTime();
    if (t <= from) t += DAY_MS;
    return t;
  }

  /** Schedule a job's first fire (at start / on register-while-started). */
  private scheduleInitial(state: JobState): void {
    const now = this.clock.now();
    const spec = state.spec;
    state.pendingMissed = false;
    let fireAt: number;

    if (spec.kind === "interval") {
      fireAt = spec.runImmediately ? now : now + spec.everyMs;
    } else if (spec.kind === "once") {
      fireAt = spec.at;
      if (fireAt <= now) {
        if (spec.catchUpIfMissed) {
          fireAt = now;
          state.pendingMissed = true;
        } else {
          // Past time, no catch-up requested -> never fires; drop it.
          this.jobs.delete(spec.id);
          return;
        }
      }
    } else {
      fireAt = this.nextDailyAt(spec.hour, spec.minute, now);
    }

    this.arm(state, fireAt);
  }

  /** Schedule the following occurrence of a repeating job (fixed cadence). */
  private scheduleFollowing(state: JobState): void {
    if (!this.started || !this.jobs.has(state.spec.id)) return;
    const spec = state.spec;
    const now = this.clock.now();
    let fireAt: number;

    if (spec.kind === "interval") {
      fireAt = state.scheduledFor + spec.everyMs;
      // Handler ran longer than the interval: skip missed slots, don't burst.
      if (fireAt <= now) fireAt = now + spec.everyMs;
    } else if (spec.kind === "daily") {
      fireAt = this.nextDailyAt(spec.hour, spec.minute, state.scheduledFor);
      if (fireAt <= now) fireAt = this.nextDailyAt(spec.hour, spec.minute, now);
    } else {
      return; // 'once' never reschedules
    }

    this.arm(state, fireAt);
  }

  private arm(state: JobState, fireAt: number): void {
    state.scheduledFor = fireAt;
    state.timer = this.clock.setTimer(
      () => this.fire(state),
      Math.max(0, fireAt - this.clock.now()),
    );
  }

  private fire(state: JobState): void {
    state.timer = null;
    const spec = state.spec;

    // Fixed cadence: arm the NEXT occurrence now (before running the handler),
    // so a single timer is always pending and cadence doesn't drift with
    // handler duration. 'once' jobs are not rearmed.
    const scheduledFor = state.scheduledFor;
    const missed = state.pendingMissed;
    state.pendingMissed = false;
    if (spec.kind !== "once") {
      this.scheduleFollowing(state);
    }

    // Overlap guard: if the previous run is still in flight, drop this tick.
    // The next occurrence is already armed above, so cadence resumes cleanly.
    if (state.running) {
      state.skipped++;
      return;
    }

    const ctx: JobContext = {
      jobId: spec.id,
      scheduledFor,
      firedAt: this.clock.now(),
      missed,
    };
    state.running = true;

    Promise.resolve()
      .then(() => spec.handler(ctx))
      .then(() => {
        state.runs++;
      })
      .catch((err) => {
        state.errors++;
        this.onError?.(spec.id, err);
      })
      .finally(() => {
        state.running = false;
        if (spec.kind === "once") this.jobs.delete(spec.id);
      });
  }
}
