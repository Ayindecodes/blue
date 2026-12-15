import { randomUUID } from 'node:crypto';
import { LockTimeoutError, withLock, type Coordination } from '../infra/coordination.js';
import { DomainError, isDomainError, PanelError } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';
import type { PanelClient, PanelNumber, TempNumbersGateway } from '../panel/types.js';
import type { Allocation, Settings, Store, TelegramAccount } from '../store/types.js';
import type { AccountService } from './accounts.js';
import type { Actor } from './actor.js';
import type { AuditService } from './audit.js';
import type { OtpDecision, OtpGateService } from './otpGate.js';
import type { RangeService, RangeView } from './ranges.js';

export const GLOBAL_ALLOCATION_LOCK = 'alloc:global';

export interface AllocationConfig {
  mode: 'live' | 'dry_run';
  /** Blue SMS payment term string, e.g. "7/1". */
  payterm: string;
}

export interface Eligibility {
  account: TelegramAccount;
  client: PanelClient;
  settings: Settings;
  decision: OtpDecision;
  quantity: number;
}

export interface AllocationResult {
  allocation: Allocation;
  requested: number;
  /** True when this request key had already been fulfilled (Telegram retry / double click). */
  duplicate: boolean;
  dryRun: boolean;
}

const asDomain = (err: unknown): unknown => (err instanceof PanelError ? err.toDomain() : err);

/** Choose the MSISDN list that should go in the bot DB / Telegram file after a panel allocate. */
export function pickConfirmedMsisdns(input: {
  candidates: Array<{ number: string }>;
  fromCandidates: string[];
  reportedNumbers: string[];
  newlyAssigned: string[];
  quantity: number;
}): string[] {
  const { candidates, fromCandidates, reportedNumbers, newlyAssigned, quantity } = input;
  const cap = (nums: string[]) => nums.slice(0, quantity);

  if (fromCandidates.length > 0 && fromCandidates.length === candidates.length) {
    return fromCandidates;
  }
  if (reportedNumbers.length > 0) {
    return cap(reportedNumbers);
  }
  if (newlyAssigned.length > 0) {
    return cap(newlyAssigned);
  }
  return fromCandidates;
}

export class AllocationService {
  constructor(
    private readonly store: Store,
    private readonly gateway: TempNumbersGateway,
    private readonly coord: Coordination,
    private readonly accounts: AccountService,
    private readonly ranges: RangeService,
    private readonly otp: OtpGateService,
    private readonly audit: AuditService,
    private readonly logger: Logger,
    private readonly config: AllocationConfig,
  ) {}

  get dryRun(): boolean {
    return this.config.mode === 'dry_run';
  }

  /**
   * Everything that must hold before a user may request numbers: bot on, linked, client active on
   * the panel, OTP gate satisfied. Used by `/add` (before showing ranges) and again at allocation.
   */
  async checkEligibility(user: Actor): Promise<Eligibility> {
    const settings = await this.store.settings.get();
    if (!settings.botEnabled) throw new DomainError('BOT_DISABLED');
    const account = await this.accounts.requireActiveAccount(user.id);

    let client: PanelClient | null;
    try {
      client = await this.gateway.findClientById(account.clientId);
    } catch (err) {
      throw asDomain(err);
    }
    if (!client || !client.active) throw new DomainError('CLIENT_INACTIVE');

    const decision = await this.otp.evaluate({ id: client.id, username: client.username });
    if (!decision.allowed) {
      throw new DomainError('OTP_RESTRICTED', 'OTP gate not met', { count: decision.count, gate: decision.gate });
    }
    const override = await this.store.overrides.get(client.id);
    const quantity = override?.numberLimit ?? settings.numbersPerAdd;
    return { account, client, settings, decision, quantity };
  }

  /**
   * Allocates a batch from `rangeId` to the user's linked client. `requestKey` identifies the
   * user's choice (menu + range) and makes retries and double clicks idempotent.
   */
  async allocate(user: Actor, rangeId: number, requestKey: string): Promise<AllocationResult> {
    try {
      return await withLock(this.coord, `user-alloc:${user.id}`, { ttlMs: 120_000, waitMs: 1_500 }, () =>
        this.allocateLocked(user, rangeId, requestKey),
      );
    } catch (err) {
      if (err instanceof LockTimeoutError) throw new DomainError('DUPLICATE_REQUEST', 'Another request is in progress');
      throw err;
    }
  }

  private async allocateLocked(user: Actor, rangeId: number, clientKey: string): Promise<AllocationResult> {
    // Keys are scoped to the user so one user's key can never resolve to another user's batch.
    const requestKey = `${user.id}:${clientKey}`;
    // Idempotency first: a retried request that already succeeded must return the original batch,
    // not be re-evaluated (the OTP gate would now count that very batch as "previous").
    const previous = await this.store.allocations.findByRequestKey(requestKey);
    if (previous?.status === 'succeeded') {
      return { allocation: previous, requested: previous.requested, duplicate: true, dryRun: previous.source === 'dry_run' };
    }
    if (previous?.status === 'pending') throw new DomainError('DUPLICATE_REQUEST');

    const eligibility = await this.checkEligibility(user);
    const { client, decision, quantity } = eligibility;
    const range = await this.ranges.getForUser(rangeId).catch((err) => {
      throw asDomain(err);
    });

    const pending = {
      requestKey,
      telegramUserId: user.id,
      clientId: client.id,
      clientUsername: client.username,
      rangeName: range.name,
      rangeId: range.id,
      requested: quantity,
      source: this.dryRun ? ('dry_run' as const) : ('bot' as const),
    };
    let { created, allocation } = await this.store.allocations.createPending(pending);
    if (!created) {
      if (allocation.status === 'succeeded') {
        return { allocation, requested: allocation.requested, duplicate: true, dryRun: allocation.source === 'dry_run' };
      }
      if (allocation.status === 'pending') throw new DomainError('DUPLICATE_REQUEST');
      // A failed attempt with the same key: a fresh attempt is allowed (nothing was allocated).
      ({ allocation } = await this.store.allocations.createPending({
        ...pending,
        requestKey: `${requestKey}:retry:${randomUUID().slice(0, 8)}`,
      }));
    }

    try {
      const numbers = await withLock(this.coord, GLOBAL_ALLOCATION_LOCK, { ttlMs: 60_000, waitMs: 45_000 }, () =>
        this.allocateOnPanel(client, range, quantity),
      );
      const done = await this.store.allocations.succeed(allocation.id, {
        allocated: numbers.length,
        numbers,
        payout: range.effectivePayout,
        rangeId: range.id,
        otpOverrideUsed: decision.usesOnceOverride,
      });
      if (decision.usesOnceOverride) await this.store.overrides.consumeOnceOverride(client.id);
      await this.store.accounts.touch(user.id, user.username);
      await this.audit.record(user, 'allocation.create', `client:${client.id}`, null, {
        allocationId: done.id,
        range: range.name,
        requested: quantity,
        allocated: numbers.length,
        payout: range.effectivePayout,
        dryRun: this.dryRun,
        otpReason: decision.reason,
      });
      return { allocation: done, requested: quantity, duplicate: false, dryRun: this.dryRun };
    } catch (raw) {
      const err = raw instanceof LockTimeoutError ? new DomainError('BACKEND_TIMEOUT', 'Allocation queue is busy') : asDomain(raw);
      const code = isDomainError(err) ? err.code : 'UNEXPECTED';
      await this.store.allocations.fail(allocation.id, code);
      if (!isDomainError(err) || ['ALLOCATION_FAILED', 'PAYOUT_MISCONFIGURED', 'BACKEND_TIMEOUT', 'BACKEND_UNAVAILABLE'].includes(err.code)) {
        this.logger.error({ err: raw, clientId: client.id, range: range.name }, 'Allocation failed');
        await this.audit.record(user, 'allocation.failed', `client:${client.id}`, null, { range: range.name, code });
      }
      throw err;
    }
  }

  /** Runs under the global allocation lock. Returns the MSISDNs confirmed to belong to the client. */
  private async allocateOnPanel(client: PanelClient, range: RangeView, quantity: number): Promise<string[]> {
    const candidates = await this.gateway.getUnallocatedNumbers(range.id, quantity);
    if (candidates.length === 0) throw new DomainError('RANGE_EXHAUSTED');

    const payout = range.effectivePayout;
    const underpaid = candidates.filter((n) => n.agentPayout > 0 && payout > n.agentPayout);
    if (underpaid.length > 0) {
      throw new DomainError('PAYOUT_MISCONFIGURED', `Client payout ${payout} exceeds agent payout ${underpaid[0]!.agentPayout}`);
    }
    if (this.dryRun) return candidates.map((n) => n.number);

    // Snapshot before allocate: web bulk-allocations may pick different free numbers than our candidates.
    const before = new Set((await this.gateway.getClientNumbers(client.id, range.id)).map((n) => n.number));

    let apiError: unknown = null;
    let totalUpdated: number | null = null;
    let reportedNumbers: string[] = [];
    try {
      const result = await this.gateway.allocateNumbers({
        clientId: client.id,
        rangeId: range.id,
        payout,
        payterm: this.config.payterm,
        numbers: candidates.map((n: PanelNumber) => ({ id: n.id, number: n.number })),
      });
      totalUpdated = result.totalUpdated;
      reportedNumbers = result.numbers ?? [];
    } catch (err) {
      // A timeout does not mean nothing happened: verify against the panel before deciding.
      apiError = err;
      this.logger.warn({ err, clientId: client.id, range: range.name }, 'allocate_numbers errored; verifying on panel');
    }

    const heldRows = await this.gateway.getClientNumbers(client.id, range.id);
    const held = new Set(heldRows.map((n) => n.number));
    const fromCandidates = candidates.filter((n) => held.has(n.number)).map((n) => n.number);
    const newlyAssigned = heldRows.filter((n) => !before.has(n.number)).map((n) => n.number);
    // Confirmation priority:
    // 1. Full candidate hits — Agent API assigns by number_id, so this must match.
    // 2. Bulk-allocation download — web path picks its own free stock; download is authoritative.
    //    Do NOT prefer a non-empty partial candidate overlap (common when bulk picks a different
    //    slice of the same free pool): that truncated the DM/file while the panel got full qty.
    // 3. Before/after panel diff, then partial candidate hits as last resort.
    const confirmed = pickConfirmedMsisdns({
      candidates,
      fromCandidates,
      reportedNumbers,
      newlyAssigned,
      quantity,
    });
    if (confirmed.length === 0) {
      this.logger.error({ clientId: client.id, range: range.name, totalUpdated }, 'Allocation not confirmed on panel');
      throw apiError ? asDomain(apiError) : new DomainError('ALLOCATION_FAILED', 'Panel did not allocate the numbers');
    }
    if (confirmed.length !== candidates.length) {
      this.logger.warn({ clientId: client.id, range: range.name, confirmed: confirmed.length, chosen: candidates.length, totalUpdated }, 'Partial allocation');
    }
    return confirmed;
  }

  /** The user's latest delivered batch (to re-send the .txt). */
  latestForUser(telegramUserId: number): Promise<Allocation | null> {
    return this.store.allocations.latestForTelegramUser(telegramUserId);
  }

  /** Crash recovery: anything still pending after a restart never reached the user. */
  recoverStale(): Promise<number> {
    return this.store.allocations.failStalePending(new Date(Date.now() - 5 * 60_000));
  }
}
