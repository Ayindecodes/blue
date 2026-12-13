import type { Coordination } from '../infra/coordination.js';
import { DomainError, PanelError } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';
import type { PanelClient, TempNumbersGateway } from '../panel/types.js';
import type { LinkStatus, Store, TelegramAccount } from '../store/types.js';
import type { Actor } from './actor.js';
import type { AuditService } from './audit.js';
import type { AuthService } from './auth.js';
import { normaliseUsername } from './validation.js';

/** Brute-force protection for the password step. */
export const LINK_ATTEMPT_LIMIT = 5;
export const LINK_ATTEMPT_WINDOW_MS = 15 * 60_000;

export class AccountService {
  constructor(
    private readonly store: Store,
    private readonly gateway: TempNumbersGateway,
    private readonly coord: Coordination,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly logger: Logger,
  ) {}

  /**
   * Verifies TempNumbers client credentials against the panel and links the Telegram user to that
   * client. The password is only passed through to the panel and is never stored or logged.
   */
  async linkWithCredentials(user: Actor, usernameInput: string, password: string): Promise<{ account: TelegramAccount; client: PanelClient }> {
    const limit = await this.coord.hit(`link:${user.id}`, LINK_ATTEMPT_LIMIT, LINK_ATTEMPT_WINDOW_MS);
    if (!limit.allowed) {
      throw new DomainError('RATE_LIMITED', 'Too many attempts', { retryAfterMs: limit.retryAfterMs });
    }
    const username = normaliseUsername(usernameInput);
    if (!password) throw new DomainError('INVALID_CREDENTIALS');

    const current = await this.store.accounts.findByTelegramId(user.id);
    if (current?.status === 'suspended') throw new DomainError('USER_SUSPENDED');

    let client: PanelClient | null;
    try {
      client = await this.gateway.findClientByUsername(username);
    } catch (err) {
      throw err instanceof PanelError ? err.toDomain() : err;
    }
    // Same answer for "no such client" and "wrong password": usernames are not enumerable.
    if (!client) throw new DomainError('INVALID_CREDENTIALS');
    if (!client.active) throw new DomainError('CLIENT_INACTIVE');

    const clientAccounts = await this.store.accounts.listByClientId(client.id);
    if (clientAccounts.some((a) => a.status === 'suspended')) throw new DomainError('USER_SUSPENDED');

    let check;
    try {
      check = await this.gateway.verifyClientCredentials(client.username, password);
    } catch (err) {
      throw err instanceof PanelError ? err.toDomain() : err;
    }
    if (!check.ok) {
      if (check.reason === 'throttled') throw new DomainError('LOGIN_THROTTLED');
      if (check.reason === 'busy') throw new DomainError('PANEL_BUSY', 'Panel login is busy');
      if (check.reason === 'not_client') throw new DomainError('NOT_A_CLIENT');
      throw new DomainError('INVALID_CREDENTIALS');
    }

    const { account, displaced } = await this.store.accounts.link({
      telegramUserId: user.id,
      telegramUsername: user.username,
      clientId: client.id,
      clientUsername: client.username,
    });
    await this.audit.record(user, 'account.link', `client:${client.id}`, current ? { clientId: current.clientId, status: current.status } : null, {
      clientId: client.id,
      clientUsername: client.username,
    });
    for (const old of displaced) {
      await this.audit.record(user, 'account.link_transferred', `client:${client.id}`, { telegramUserId: old.telegramUserId }, { telegramUserId: user.id });
    }
    this.logger.info({ telegramUserId: user.id, clientId: client.id }, 'Telegram account linked');
    return { account, client };
  }

  /** The caller's active link, or a NOT_LINKED / USER_SUSPENDED error. */
  async requireActiveAccount(telegramUserId: number): Promise<TelegramAccount> {
    const account = await this.store.accounts.findByTelegramId(telegramUserId);
    if (!account || account.status === 'unlinked') throw new DomainError('NOT_LINKED');
    if (account.status === 'suspended') throw new DomainError('USER_SUSPENDED');
    return account;
  }

  findByTelegramId(telegramUserId: number): Promise<TelegramAccount | null> {
    return this.store.accounts.findByTelegramId(telegramUserId);
  }

  async unlinkSelf(user: Actor): Promise<void> {
    const account = await this.requireActiveAccount(user.id);
    await this.store.accounts.setStatus(user.id, 'unlinked');
    await this.audit.record(user, 'account.unlink', `client:${account.clientId}`, 'active', 'unlinked');
  }

  // ─── Admin operations ─────────────────────────────────────────────────────

  async list(actor: Actor, offset: number, limit: number, status?: LinkStatus) {
    await this.auth.requireAdmin(actor);
    return this.store.accounts.list({ offset, limit, status });
  }

  async search(actor: Actor, query: string): Promise<TelegramAccount[]> {
    await this.auth.requireAdmin(actor);
    if (!query.trim()) return [];
    return this.store.accounts.search(query, 10);
  }

  async get(actor: Actor, telegramUserId: number): Promise<TelegramAccount> {
    await this.auth.requireAdmin(actor);
    const account = await this.store.accounts.findByTelegramId(telegramUserId);
    if (!account) throw new DomainError('NOT_FOUND', 'User not found');
    return account;
  }

  async adminUnlink(actor: Actor, telegramUserId: number): Promise<TelegramAccount> {
    const account = await this.get(actor, telegramUserId);
    const updated = (await this.store.accounts.setStatus(telegramUserId, 'unlinked'))!;
    await this.audit.record(actor, 'account.unlink', `tg:${telegramUserId}`, account.status, 'unlinked');
    return updated;
  }

  async setSuspended(actor: Actor, telegramUserId: number, suspended: boolean): Promise<TelegramAccount> {
    const account = await this.get(actor, telegramUserId);
    if (!suspended && account.status !== 'suspended') return account;
    if (!suspended) {
      const active = await this.store.accounts.findActiveByClientId(account.clientId);
      if (active && active.telegramUserId !== telegramUserId) {
        // Another Telegram user holds this client now; restoring would create two active links.
        const updated = (await this.store.accounts.setStatus(telegramUserId, 'unlinked'))!;
        await this.audit.record(actor, 'account.unsuspend', `tg:${telegramUserId}`, 'suspended', 'unlinked');
        return updated;
      }
    }
    const status: LinkStatus = suspended ? 'suspended' : 'active';
    const updated = (await this.store.accounts.setStatus(telegramUserId, status))!;
    await this.audit.record(actor, suspended ? 'account.suspend' : 'account.unsuspend', `tg:${telegramUserId}`, account.status, status);
    return updated;
  }
}
