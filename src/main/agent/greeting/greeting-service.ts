import { composeGreeting, GreetingMeeting } from "./compose";

// Presence: speak a brief on the day's first unlock/login, a short welcome
// back after that. All effects injected; guards: enabled, not busy, ≥60s
// since the last greeting (long enough to stop Win+L spam, short enough that
// a re-unlock still says hello). Impure shell over the pure composer.

export interface GreetingDeps {
  /** voiceEnabled && greetingEnabled */
  isEnabled(): boolean;
  /** A brain turn is in flight or speech went out in the last ~10s. */
  isBusy(): boolean;
  meetingsToday(): GreetingMeeting[];
  /** One-shot spoken output (outOfBand — the notch controller is idle). */
  speak(text: string): void;
  getState(): { lastGreetingDate?: string; lastGreetingAt?: number };
  setState(s: { lastGreetingDate: string; lastGreetingAt: number }): void;
  now(): Date;
}

const THROTTLE_MS = 60_000;

const localDate = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;

export class GreetingService {
  constructor(private readonly deps: GreetingDeps) {}

  /** Call on app launch and on every screen unlock. */
  onWake(opts?: { ignoreThrottle?: boolean }): void {
    if (!this.deps.isEnabled() || this.deps.isBusy()) return;
    const now = this.deps.now();
    const { lastGreetingDate, lastGreetingAt } = this.deps.getState();
    if (
      !opts?.ignoreThrottle &&
      typeof lastGreetingAt === "number" &&
      now.getTime() - lastGreetingAt < THROTTLE_MS
    ) {
      return;
    }
    const today = localDate(now);
    const firstOfDay = lastGreetingDate !== today;
    const text = composeGreeting(now, this.deps.meetingsToday(), firstOfDay);
    this.deps.speak(text);
    this.deps.setState({
      lastGreetingDate: today,
      lastGreetingAt: now.getTime(),
    });
  }
}
