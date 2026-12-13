import type { Logger } from '../lib/logger.js';
import type { Store } from '../store/types.js';
import { actorLabel, type Actor } from './actor.js';

export type AuditAction =
  | 'account.link'
  | 'account.link_transferred'
  | 'account.unlink'
  | 'account.suspend'
  | 'account.unsuspend'
  | 'allocation.create'
  | 'allocation.failed'
  | 'client.otp_override'
  | 'client.number_limit'
  | 'range.payout'
  | 'range.enabled'
  | 'settings.bot_enabled'
  | 'settings.numbers_per_add'
  | 'settings.otp_gate'
  | 'settings.default_payout'
  | 'payout.all'
  | 'payout.rule'
  | 'otp.unlock_all'
  | 'owner.claim'
  | 'admin.add'
  | 'admin.remove'
  | 'group.approve'
  | 'group.enabled'
  | 'group.remove'
  | 'otp.group_added'
  | 'otp.group_removed';

export class AuditService {
  constructor(
    private readonly store: Store,
    private readonly logger: Logger,
  ) {}

  /** Never throws: an audit write failure must not undo the operation that already happened. */
  async record(actor: Actor | null, action: AuditAction, target: string | null, before?: unknown, after?: unknown): Promise<void> {
    const entry = {
      actorTelegramId: actor?.id ?? null,
      actorName: actor ? actorLabel(actor) : 'system',
      action,
      target,
      before: before ?? null,
      after: after ?? null,
    };
    this.logger.info({ audit: entry }, `audit: ${action}`);
    try {
      await this.store.audit.log(entry);
    } catch (err) {
      this.logger.error({ err, audit: entry }, 'Failed to persist audit entry');
    }
  }

  list(offset: number, limit: number) {
    return this.store.audit.list({ offset, limit });
  }
}
