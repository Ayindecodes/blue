import { DomainError } from '../lib/errors.js';
import type { Store, TelegramGroup } from '../store/types.js';
import type { Actor } from './actor.js';
import type { AuditService } from './audit.js';
import type { AuthService } from './auth.js';

/** Approved Telegram groups: `/add` only works in these. */
export class GroupService {
  constructor(
    private readonly store: Store,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async isAllowed(chatId: number): Promise<boolean> {
    return (await this.store.groups.get(chatId))?.enabled === true;
  }

  async list(actor: Actor): Promise<TelegramGroup[]> {
    await this.auth.requireAdmin(actor);
    return this.store.groups.list();
  }

  async approve(actor: Actor, chatId: number, title: string): Promise<TelegramGroup> {
    await this.auth.requireAdmin(actor);
    if (chatId >= 0) throw new DomainError('INVALID_INPUT', 'Only groups can be approved');
    const group = await this.store.groups.upsert({ chatId, title, enabled: true, addedBy: actor.id });
    await this.audit.record(actor, 'group.approve', String(chatId), null, { title });
    return group;
  }

  async setEnabled(actor: Actor, chatId: number, enabled: boolean): Promise<TelegramGroup> {
    await this.auth.requireAdmin(actor);
    const group = await this.store.groups.get(chatId);
    if (!group) throw new DomainError('NOT_FOUND', 'Group not found');
    const updated = await this.store.groups.upsert({ ...group, enabled });
    await this.audit.record(actor, 'group.enabled', String(chatId), group.enabled, enabled);
    return updated;
  }

  async remove(actor: Actor, chatId: number): Promise<void> {
    await this.auth.requireAdmin(actor);
    if (!(await this.store.groups.remove(chatId))) throw new DomainError('NOT_FOUND', 'Group not found');
    await this.audit.record(actor, 'group.remove', String(chatId));
  }
}
