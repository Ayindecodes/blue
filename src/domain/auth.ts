import { timingSafeEqual } from 'node:crypto';
import { DomainError } from '../lib/errors.js';
import type { Store, TelegramAdmin } from '../store/types.js';
import type { Actor } from './actor.js';
import type { AuditService } from './audit.js';

export interface OwnerConfig {
  /** Fixed owner (existing deployments). Takes precedence over the claim code. */
  ownerTelegramId?: number;
  /** One-time code: the first user to send `/claim <code>` becomes owner (new client instances). */
  ownerClaimCode?: string;
}

const sameText = (a: string, b: string) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
};

/**
 * Admin authorisation. Every admin operation in the domain layer calls `requireAdmin` /
 * `requireOwner` with the actor resolved from the Telegram update; buttons are never trusted.
 */
export class AuthService {
  private owner: number | null;

  constructor(
    private readonly store: Store,
    private readonly audit: AuditService,
    private readonly ownerConfig: OwnerConfig,
  ) {
    this.owner = ownerConfig.ownerTelegramId ?? null;
  }

  /** The owner's Telegram ID, or null while an instance is waiting to be claimed. */
  get ownerTelegramId(): number | null {
    return this.owner;
  }

  /**
   * Startup: with a configured owner, makes it the only `owner` row. Otherwise loads the owner
   * that claimed the instance earlier (if any).
   */
  async bootstrapOwner(): Promise<void> {
    const configured = this.ownerConfig.ownerTelegramId;
    if (configured === undefined) {
      this.owner = (await this.store.admins.list()).find((a) => a.role === 'owner')?.telegramUserId ?? null;
      return;
    }
    for (const a of await this.store.admins.list()) {
      if (a.role === 'owner' && a.telegramUserId !== configured) {
        await this.store.admins.upsert({ ...a, role: 'admin' });
      }
    }
    await this.store.admins.upsert({ telegramUserId: configured, username: null, role: 'owner', addedBy: null });
    this.owner = configured;
  }

  /** Claims an unowned instance with its one-time code. Works once; afterwards the code is dead. */
  async claimOwnership(actor: Actor, code: string): Promise<TelegramAdmin> {
    if (this.owner !== null) {
      throw new DomainError('INVALID_INPUT', this.owner === actor.id ? 'You already own this bot.' : 'This bot already has an owner.');
    }
    const expected = this.ownerConfig.ownerClaimCode;
    if (!expected || !sameText(code.trim(), expected)) throw new DomainError('INVALID_INPUT', 'That claim code is not valid.');
    const owner = await this.store.admins.upsert({ telegramUserId: actor.id, username: actor.username, role: 'owner', addedBy: null });
    this.owner = actor.id;
    await this.audit.record(actor, 'owner.claim', String(actor.id), null, { username: actor.username });
    return owner;
  }

  isOwner(id: number): boolean {
    return this.owner !== null && id === this.owner;
  }

  /**
   * True for the configured/claimed owner and for `admin` rows. If this process started before a
   * `/claim` on the main bot, the DB `owner` row is honoured and the in-memory owner is refreshed.
   */
  async isAdmin(id: number): Promise<boolean> {
    if (this.isOwner(id)) return true;
    const row = await this.store.admins.get(id);
    if (!row) return false;
    if (row.role === 'owner') {
      if (this.owner === null || this.owner === id) this.owner = id;
      return this.owner === id;
    }
    return row.role === 'admin';
  }

  async requireAdmin(actor: Actor): Promise<void> {
    if (!(await this.isAdmin(actor.id))) throw new DomainError('PERMISSION_DENIED', 'Admin access required');
  }

  async requireOwner(actor: Actor): Promise<void> {
    if (!this.isOwner(actor.id)) throw new DomainError('PERMISSION_DENIED', 'Only the owner can do this');
  }

  async listAdmins(actor: Actor): Promise<TelegramAdmin[]> {
    await this.requireAdmin(actor);
    return this.store.admins.list();
  }

  async addAdmin(actor: Actor, target: { telegramUserId: number; username: string | null }): Promise<TelegramAdmin> {
    await this.requireOwner(actor);
    if (this.isOwner(target.telegramUserId)) throw new DomainError('INVALID_INPUT', 'That user is the owner');
    const admin = await this.store.admins.upsert({ ...target, role: 'admin', addedBy: actor.id });
    await this.audit.record(actor, 'admin.add', String(target.telegramUserId), null, { username: target.username });
    return admin;
  }

  async removeAdmin(actor: Actor, telegramUserId: number): Promise<void> {
    await this.requireOwner(actor);
    if (this.isOwner(telegramUserId)) throw new DomainError('INVALID_INPUT', 'The owner cannot be removed');
    const before = await this.store.admins.get(telegramUserId);
    if (!before || !(await this.store.admins.remove(telegramUserId))) throw new DomainError('NOT_FOUND', 'Admin not found');
    await this.audit.record(actor, 'admin.remove', String(telegramUserId), { username: before.username }, null);
  }
}
