import type { Coordination } from '../infra/coordination.js';
import type { Logger } from '../lib/logger.js';
import type { Store } from '../store/types.js';
import { renderSms } from './format.js';
import { otpMessageKey } from './msgKey.js';
import type { TelegramPublisher } from './publisher.js';

export interface IncomingSms {
  number: string;
  /** CLI / sender as reported by the panel webhook. */
  sender: string;
  body: string;
  receivedAt: Date;
  clientId: number | null;
  rangeName?: string | null;
}

export interface IngestResult {
  /** False when there was no body, or the message was already seen. */
  accepted: boolean;
  created: boolean;
  posted: number;
}

const PUBLISH_CLAIM_TTL_MS = 120_000;

/**
 * Webhook-driven OTP forwarder. Records a dedupe key (never the body), then posts to active
 * OTP groups. Does not touch the re-add OTP gate.
 */
export class OtpForwardService {
  constructor(
    private readonly store: Store,
    private readonly publisher: TelegramPublisher,
    private readonly logger: Logger,
    private readonly footer: string,
    /** Optional: prevents concurrent webhook retries from double-posting the same SMS. */
    private readonly coord?: Coordination,
  ) {}

  async ingest(sms: IncomingSms): Promise<IngestResult> {
    const body = sms.body?.trim() ?? '';
    if (!body || !sms.number) return { accepted: false, created: false, posted: 0 };

    const msgKey = otpMessageKey({
      receivedAt: sms.receivedAt,
      number: sms.number,
      sender: sms.sender || '',
      body,
    });

    const { created, message } = await this.store.otpMessages.record({
      msgKey,
      number: sms.number.slice(0, 32),
      sender: (sms.sender || 'unknown').slice(0, 64),
      clientId: sms.clientId,
      receivedAt: sms.receivedAt,
    });

    if (message.posted) return { accepted: true, created, posted: 0 };

    // Claim the publish slot so overlapping webhook retries cannot both send.
    if (this.coord) {
      const claimed = await this.coord.setIfAbsent(`otp:pub:${msgKey}`, '1', PUBLISH_CLAIM_TTL_MS);
      if (!claimed) return { accepted: true, created, posted: 0 };
    } else if (!created) {
      // Without coordination, only the insert winner publishes (avoids double-send; may skip a failed first attempt until a later unique retry path).
      return { accepted: true, created: false, posted: 0 };
    }

    const text = renderSms(
      {
        number: sms.number,
        sender: sms.sender || 'unknown',
        body,
        receivedAt: sms.receivedAt,
        rangeName: sms.rangeName,
      },
      this.footer,
    );

    let posted = 0;
    try {
      const chats = await this.publisher.activeChatIds();
      for (const chatId of chats) {
        // Per-group delivery claim: a partial success can finish the remaining chats on retry without re-spamming.
        if (this.coord) {
          const fresh = await this.coord.setIfAbsent(`otp:deliv:${msgKey}:${chatId}`, '1', PUBLISH_CLAIM_TTL_MS * 10);
          if (!fresh) {
            posted++; // already delivered (or claimed) for this chat
            continue;
          }
        }
        const ok = await this.publisher.send(chatId, text);
        if (ok) posted++;
        else if (this.coord) await this.coord.del(`otp:deliv:${msgKey}:${chatId}`).catch(() => undefined);
      }
      // Only mark complete when every active group accepted (or was already delivered).
      if (chats.length > 0 && posted >= chats.length) await this.store.otpMessages.markPosted(msgKey);
      else {
        if (posted > 0 && posted < chats.length) {
          this.logger.warn({ msgKey, posted, chats: chats.length }, 'OTP SMS delivered to only some groups; left unposted for retry');
        }
        // Release the publish claim so a later webhook retry can finish delivery.
        if (this.coord) await this.coord.del(`otp:pub:${msgKey}`).catch(() => undefined);
      }
    } catch (err) {
      this.logger.warn({ err, msgKey }, 'OTP publish failed');
      if (this.coord) await this.coord.del(`otp:pub:${msgKey}`).catch(() => undefined);
    }
    return { accepted: true, created, posted };
  }

  async cleanup(retentionDays: number): Promise<number> {
    const olderThan = new Date(Date.now() - retentionDays * 24 * 60 * 60_000);
    return this.store.otpMessages.cleanup(olderThan);
  }
}
