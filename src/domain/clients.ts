import { DomainError, PanelError } from '../lib/errors.js';
import type { PanelClient, TempNumbersGateway } from '../panel/types.js';
import type { Allocation, ClientOverride, OtpOverride, Store, TelegramAccount } from '../store/types.js';
import type { AccountService } from './accounts.js';
import type { Actor } from './actor.js';
import type { AuditService } from './audit.js';
import type { AuthService } from './auth.js';
import type { OtpDecision, OtpGateService } from './otpGate.js';
import { NUMBER_LIMIT_MAX } from './validation.js';

/** OTP view of one panel client (linked to Telegram or not). */
export interface ClientOtpStatus {
  client: PanelClient;
  override: OtpOverride;
  /** Null when it could not be computed (panel unreachable). */
  otp: OtpDecision | null;
}

export interface ClientProfile {
  account: TelegramAccount;
  override: ClientOverride | null;
  defaultNumberLimit: number;
  effectiveNumberLimit: number;
  allocations: number;
  lastAllocation: Allocation | null;
  /** Null when the OTP status could not be computed (panel unreachable). */
  otp: OtpDecision | null;
}

/** Admin view of a linked client and its per-client overrides. */
export class ClientAdminService {
  constructor(
    private readonly store: Store,
    private readonly gateway: TempNumbersGateway,
    private readonly accounts: AccountService,
    private readonly otp: OtpGateService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  /** `reconcile` also checks the panel CDR (slow, throttled); off by default for snappy menus. */
  async profile(actor: Actor, telegramUserId: number, opts: { reconcile?: boolean } = {}): Promise<ClientProfile> {
    const account = await this.accounts.get(actor, telegramUserId);
    const [override, settings, allocations, lastAllocation] = await Promise.all([
      this.store.overrides.get(account.clientId),
      this.store.settings.get(),
      this.store.allocations.countSucceeded(account.clientId),
      this.store.allocations.latestSucceeded(account.clientId),
    ]);
    const otp = await this.otp
      .evaluate({ id: account.clientId, username: account.clientUsername }, { reconcile: opts.reconcile ?? false })
      .catch(() => null);
    return {
      account,
      override,
      defaultNumberLimit: settings.numbersPerAdd,
      effectiveNumberLimit: override?.numberLimit ?? settings.numbersPerAdd,
      allocations,
      lastAllocation,
      otp,
    };
  }

  /** The agent's real clients from the panel, optionally filtered by username or ID. */
  async listPanelClients(actor: Actor, query?: string): Promise<PanelClient[]> {
    await this.auth.requireAdmin(actor);
    let clients: PanelClient[];
    try {
      clients = await this.gateway.listClients();
    } catch (err) {
      throw err instanceof PanelError ? err.toDomain() : err;
    }
    const q = query?.trim().replace(/^@/, '').toLowerCase();
    return clients
      .filter((c) => !q || c.username.toLowerCase().includes(q) || String(c.id) === q)
      .sort((a, b) => a.username.toLowerCase().localeCompare(b.username.toLowerCase()));
  }

  private async requirePanelClient(clientId: number): Promise<PanelClient> {
    let client: PanelClient | null;
    try {
      client = await this.gateway.findClientById(clientId);
    } catch (err) {
      throw err instanceof PanelError ? err.toDomain() : err;
    }
    if (!client) throw new DomainError('NOT_FOUND', 'Client not found on the panel');
    return client;
  }

  async otpStatusForClient(actor: Actor, clientId: number): Promise<ClientOtpStatus> {
    await this.auth.requireAdmin(actor);
    const client = await this.requirePanelClient(clientId);
    const override = (await this.store.overrides.get(clientId))?.otpOverride ?? 'none';
    const otp = await this.otp.evaluate({ id: client.id, username: client.username }, { reconcile: false }).catch(() => null);
    return { client, override, otp };
  }

  /**
   * "Remove OTP Limit for a client": unlocks that client's next add only (one-time override).
   * Other clients and the global OTP limit are untouched.
   */
  async removeOtpLimitForClient(actor: Actor, clientId: number): Promise<PanelClient> {
    await this.auth.requireAdmin(actor);
    const client = await this.requirePanelClient(clientId);
    const before = await this.store.overrides.get(clientId);
    await this.store.overrides.upsert(clientId, { otpOverride: 'once' }, actor.id);
    await this.audit.record(actor, 'client.otp_override', `client:${clientId}`, before?.otpOverride ?? 'none', 'once');
    return client;
  }

  async setOtpOverride(actor: Actor, telegramUserId: number, value: OtpOverride): Promise<ClientOverride> {
    const account = await this.accounts.get(actor, telegramUserId);
    const before = await this.store.overrides.get(account.clientId);
    const after = await this.store.overrides.upsert(account.clientId, { otpOverride: value }, actor.id);
    await this.audit.record(actor, 'client.otp_override', `client:${account.clientId}`, before?.otpOverride ?? 'none', value);
    return after;
  }

  async setNumberLimit(actor: Actor, telegramUserId: number, limit: number | null): Promise<ClientOverride> {
    const account = await this.accounts.get(actor, telegramUserId);
    if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > NUMBER_LIMIT_MAX)) {
      throw new DomainError('INVALID_NUMBER_LIMIT', `Number limit must be between 1 and ${NUMBER_LIMIT_MAX}`);
    }
    const before = await this.store.overrides.get(account.clientId);
    const after = await this.store.overrides.upsert(account.clientId, { numberLimit: limit }, actor.id);
    await this.audit.record(actor, 'client.number_limit', `client:${account.clientId}`, before?.numberLimit ?? 'default', limit ?? 'default');
    return after;
  }
}
