/**
 * Runs tasks one at a time with a minimum gap between task starts. Used for panel pages that
 * penalise rapid refreshes (the CDR report demands >= 15 s between loads).
 */
export class Pacer {
  private tail: Promise<unknown> = Promise.resolve();
  private lastStart = 0;

  constructor(
    private readonly minIntervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Milliseconds a task queued now would wait before starting (approximate). */
  get pendingDelayMs(): number {
    return Math.max(0, this.lastStart + this.minIntervalMs - this.now());
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      const wait = this.lastStart + this.minIntervalMs - this.now();
      if (this.lastStart > 0 && wait > 0) await this.sleep(wait);
      this.lastStart = this.now();
      return task();
    });
    this.tail = result.catch(() => undefined);
    return result;
  }
}
