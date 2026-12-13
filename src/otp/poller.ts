import type { Logger } from '../lib/logger.js';
import { PanelError } from '../lib/errors.js';
import type { TempNumbersGateway } from '../panel/types.js';
import type { OtpForwardService } from './forward.js';

/**
 * Mediatel-style fallback: when the SMS webhook cannot reach this host (localhost/UFW),
 * poll Agent API CDR (and `/v1/messages` / web `/api/v1/messages` when available).
 */
export class OtpMessagePoller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private since: Date;
  private backoffSec: number;

  constructor(
    private readonly gateway: TempNumbersGateway,
    private readonly forward: OtpForwardService,
    private readonly logger: Logger,
    private readonly pollSeconds: number,
  ) {
    this.since = new Date(Date.now() - 60_000);
    this.backoffSec = pollSeconds;
  }

  start(): void {
    if (this.timer) return;
    this.logger.info({ pollSeconds: this.pollSeconds }, 'OTP message poller started (webhook fallback)');
    this.timer = setInterval(() => void this.tick(), this.pollSeconds * 1000);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const rows = await this.gateway.listRecentSms({ pageSize: 50, since: this.since });
      let newest = this.since;
      let posted = 0;
      // Oldest first so chat order matches arrival.
      const ordered = [...rows].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
      for (const row of ordered) {
        if (row.receivedAt > newest) newest = row.receivedAt;
        const body = row.body?.trim() ?? '';
        if (!body || !row.number) continue;
        const result = await this.forward.ingest({
          number: row.number,
          sender: row.cli || 'unknown',
          body,
          receivedAt: row.receivedAt,
          clientId: null,
          rangeName: row.rangeName,
        });
        if (result.posted > 0) posted++;
      }
      if (ordered.length > 0) this.since = new Date(newest.getTime() + 1);
      this.backoffSec = this.pollSeconds;
      if (posted > 0) this.logger.info({ posted, scanned: ordered.length }, 'OTP poller forwarded SMS');
    } catch (err) {
      if (err instanceof PanelError && err.kind === 'busy') {
        this.logger.warn({ err: err.message }, 'OTP poller: panel busy — backing off (not a user cooldown)');
        this.backoffSec = Math.min(this.backoffSec * 2, 300);
      } else {
        this.logger.warn({ err }, 'OTP poller failed');
        this.backoffSec = Math.min(this.backoffSec * 2, 120);
      }
    } finally {
      this.running = false;
    }
  }
}
