import { PanelError } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';
import type { TempNumbersGateway } from '../panel/types.js';

export interface PanelStatus {
  /** null until the first check has run. */
  ok: boolean | null;
  checkedAt: string | null;
  error: string | null;
  /** When the current run of failures started (null while healthy). */
  failingSince: string | null;
}

/**
 * Periodically confirms the bot can still log in to the panel, so a changed password or a panel
 * outage is noticed even while nobody uses the bot. The result is shown on /health, which the
 * server watchdog reads to alert the owner.
 */
export class PanelMonitor {
  private status: PanelStatus = { ok: null, checkedAt: null, error: null, failingSince: null };
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly gateway: Pick<TempNumbersGateway, 'checkPanel'>,
    private readonly logger: Logger,
    private readonly intervalMs = 10 * 60_000,
  ) {}

  get current(): PanelStatus {
    return { ...this.status };
  }

  async checkNow(): Promise<PanelStatus> {
    const at = new Date().toISOString();
    try {
      await this.gateway.checkPanel();
      if (this.status.ok === false) this.logger.info('Panel login works again');
      this.status = { ok: true, checkedAt: at, error: null, failingSince: null };
    } catch (err) {
      if (err instanceof PanelError && (err.kind === 'throttled' || err.kind === 'busy')) {
        // Panel login cooldown / shared 429 is not a credential outage: keep the last verdict.
        this.status = {
          ...this.status,
          checkedAt: at,
          error: err.kind === 'busy' ? 'panel busy (HTTP 429 / shared limit)' : 'login throttled by panel (retrying)',
        };
        return this.current;
      }
      const error = err instanceof PanelError ? (err.kind === 'auth' ? 'login rejected (password changed or account blocked?)' : err.message) : String((err as Error).message);
      this.logger.warn({ error }, 'Panel check failed');
      this.status = { ok: false, checkedAt: at, error, failingSince: this.status.ok === false ? this.status.failingSince : at };
    }
    return this.current;
  }

  start(firstDelayMs = 30_000): void {
    const run = () => void this.checkNow().catch(() => undefined);
    const first = setTimeout(run, firstDelayMs);
    const every = setInterval(run, this.intervalMs);
    first.unref();
    every.unref();
    this.timers.push(first, every);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
}
