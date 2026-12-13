import type { Coordination } from '../infra/coordination.js';
import { DomainError, PanelError } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';
import type { TempNumbersGateway } from '../panel/types.js';
import type { Allocation, Store } from '../store/types.js';

export type OtpReason =
  | 'gate_disabled'
  | 'override_always'
  | 'unlock_all'
  | 'override_once'
  | 'released'
  | 'no_previous'
  | 'met'
  | 'restricted';

export interface OtpDecision {
  allowed: boolean;
  reason: OtpReason;
  gate: number;
  /** SMS counted on the previous batch (null when not evaluated). */
  count: number | null;
  previous: Allocation | null;
  usesOnceOverride: boolean;
}

export interface ClientRef {
  id: number;
  username: string;
}

/** Same key for webhook and CDR sources, so an SMS seen by both is only counted once. */
export const smsDedupeKey = (clientId: number, number: string, receivedAt: Date, cli: string): string =>
  `${clientId}|${number}|${receivedAt.toISOString()}|${cli.trim().toLowerCase()}`;

const CDR_RESULT_TTL_MS = 60_000;
const NO_IMPORT_TTL_MS = 10 * 60_000;

/**
 * The OTP / re-add gate, as the existing bot enforces it: a client may only receive a new batch
 * after at least `otpGate` SMS were received on the numbers of their previous batch.
 */
export class OtpGateService {
  constructor(
    private readonly store: Store,
    private readonly gateway: TempNumbersGateway,
    private readonly coord: Coordination,
    private readonly logger: Logger,
    /** In dry-run mode, simulated batches count as "previous" so the gate can be tested end-to-end. */
    private readonly includeDryRun: boolean,
  ) {}

  /**
   * The client's previous batch. Prefers the bot's own records; if there are none (e.g. right after
   * migrating from the old bot) the latest Bulk Allocation is imported from the panel.
   */
  async previousBatch(client: ClientRef): Promise<Allocation | null> {
    const own = await this.store.allocations.latestSucceeded(client.id, { includeDryRun: this.includeDryRun });
    if (own) return own;
    const negKey = `otp:noimport:${client.id}`;
    if (await this.coord.getJson<boolean>(negKey)) return null;

    const panel = await this.gateway.latestBulkAllocation(client.username);
    if (!panel || panel.numbers.length === 0) {
      await this.coord.setJson(negKey, true, NO_IMPORT_TTL_MS);
      return null;
    }
    this.logger.info({ clientId: client.id, allocatedAt: panel.allocatedAt, count: panel.numbers.length }, 'Imported previous batch from panel');
    return this.store.allocations.importPanelAllocation({
      clientId: client.id,
      clientUsername: client.username,
      rangeName: panel.rangeName,
      numbers: panel.numbers,
      allocatedAt: panel.allocatedAt,
    });
  }

  /** SMS received on `batch` since it was allocated. Reconciles with the panel CDR when below `gate`. */
  async countUsage(client: ClientRef, batch: Allocation, gate: number, reconcile: boolean): Promise<number> {
    const since = batch.completedAt ?? batch.createdAt;
    const local = await this.store.sms.countForNumbers(client.id, batch.numbers, since);
    if (local >= gate || !reconcile) return local;

    const cacheKey = `otp:cdr:${client.id}:${batch.id}`;
    const cached = await this.coord.getJson<number>(cacheKey);
    if (cached !== null) return Math.max(local, cached);

    let records;
    try {
      records = await this.gateway.listClientSms(client.id, since);
    } catch (err) {
      this.logger.warn({ err, clientId: client.id }, 'CDR reconciliation failed');
      if (err instanceof PanelError) throw new DomainError('BACKEND_UNAVAILABLE', 'Could not verify SMS usage');
      throw err;
    }
    const numbers = new Set(batch.numbers);
    let count = 0;
    for (const r of records) {
      if (!numbers.has(r.number) || r.receivedAt < since) continue;
      count++;
      await this.store.sms.record({
        dedupeKey: smsDedupeKey(client.id, r.number, r.receivedAt, r.cli),
        clientId: client.id,
        number: r.number,
        receivedAt: r.receivedAt,
      });
    }
    await this.coord.setJson(cacheKey, count, CDR_RESULT_TTL_MS);
    return Math.max(local, count);
  }

  async evaluate(client: ClientRef, opts: { reconcile?: boolean } = {}): Promise<OtpDecision> {
    const { otpGate: gate, otpUnlockAllAt } = await this.store.settings.get();
    const base = { gate, count: null, previous: null, usesOnceOverride: false };
    if (gate <= 0) return { ...base, allowed: true, reason: 'gate_disabled' };

    const override = await this.store.overrides.get(client.id);
    if (override?.otpOverride === 'always') return { ...base, allowed: true, reason: 'override_always' };

    let previous: Allocation | null;
    try {
      previous = await this.previousBatch(client);
    } catch (err) {
      if (err instanceof PanelError) throw err.toDomain();
      throw err;
    }
    if (!previous) return { ...base, allowed: true, reason: 'no_previous' };
    // "Remove OTP Limit for all": a batch allocated before that moment no longer blocks the client.
    // Checked before the client's own one-time override so that override is not used up needlessly.
    const batchTime = previous.completedAt ?? previous.createdAt;
    if (otpUnlockAllAt && batchTime.getTime() <= Date.parse(otpUnlockAllAt)) {
      return { ...base, previous, allowed: true, reason: 'unlock_all' };
    }
    if (override?.otpOverride === 'once') {
      return { ...base, previous, allowed: true, reason: 'override_once', usesOnceOverride: true };
    }

    const since = previous.completedAt ?? previous.createdAt;
    const local = await this.store.sms.countForNumbers(client.id, previous.numbers, since);
    if (local >= gate) return { gate, count: local, previous, usesOnceOverride: false, allowed: true, reason: 'met' };

    // The panel took the whole previous batch back: the client can no longer generate SMS on it,
    // so it must not block them. Checked before the (slow, throttled) SMS report.
    if (previous.source !== 'dry_run' && (await this.previousBatchReleased(client, previous))) {
      return { gate, count: local, previous, usesOnceOverride: false, allowed: true, reason: 'released' };
    }

    const count = await this.countUsage(client, previous, gate, opts.reconcile ?? true);
    const allowed = count >= gate;
    return { gate, count, previous, usesOnceOverride: false, allowed, reason: allowed ? 'met' : 'restricted' };
  }

  /**
   * True when the client holds none of the previous batch's numbers on the panel any more.
   * If the panel cannot be asked, returns false so the normal OTP limit applies (never fails open).
   */
  private async previousBatchReleased(client: ClientRef, batch: Allocation): Promise<boolean> {
    if (batch.numbers.length === 0) return false;
    try {
      const held = new Set((await this.gateway.getClientNumbers(client.id)).map((n) => n.number));
      const released = !batch.numbers.some((n) => held.has(n));
      if (released) this.logger.info({ clientId: client.id, batch: batch.id }, 'Previous batch released on the panel; OTP limit not applied');
      return released;
    } catch (err) {
      this.logger.warn({ err, clientId: client.id }, 'Could not check whether the previous batch was released');
      return false;
    }
  }

  /** Records one SMS pushed by the panel webhook. Returns false for duplicates / unknown clients. */
  async recordWebhookSms(e: { clientId: number; number: string; receivedAt: Date; cli: string }): Promise<boolean> {
    if (!e.clientId || !e.number) return false;
    return this.store.sms.record({
      dedupeKey: smsDedupeKey(e.clientId, e.number, e.receivedAt, e.cli),
      clientId: e.clientId,
      number: e.number,
      receivedAt: e.receivedAt,
    });
  }
}
