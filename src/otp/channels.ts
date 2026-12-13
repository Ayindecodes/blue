import { DomainError } from '../lib/errors.js';
import type { Actor } from '../domain/actor.js';
import type { AuthService } from '../domain/auth.js';
import type { AuditService } from '../domain/audit.js';
import type { OtpChannel, Store } from '../store/types.js';

/** Register / stop OTP posting groups. Admins are the same people as the main bot. */
export class OtpChannelService {
  constructor(
    private readonly store: Store,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async register(actor: Actor, chatId: number, title: string | null): Promise<OtpChannel> {
    await this.auth.requireAdmin(actor);
    if (chatId >= 0) throw new DomainError('INVALID_INPUT', 'That chat is not a group.');
    const channel = await this.store.otpChannels.upsert({
      chatId,
      title,
      addedBy: actor.id,
      isActive: true,
    });
    await this.audit.record(actor, 'otp.group_added', String(chatId), null, { title });
    return channel;
  }

  async stop(actor: Actor, chatId: number): Promise<void> {
    await this.auth.requireAdmin(actor);
    const before = await this.store.otpChannels.get(chatId);
    await this.store.otpChannels.setActive(chatId, false);
    await this.audit.record(actor, 'otp.group_removed', String(chatId), before, { isActive: false });
  }

  async listActive(actor: Actor): Promise<OtpChannel[]> {
    await this.auth.requireAdmin(actor);
    return this.store.otpChannels.listActive();
  }

  async status(actor: Actor): Promise<{ groups: OtpChannel[]; postedToday: number }> {
    await this.auth.requireAdmin(actor);
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    return {
      groups: await this.store.otpChannels.listActive(),
      postedToday: await this.store.otpMessages.countPostedSince(since),
    };
  }
}
