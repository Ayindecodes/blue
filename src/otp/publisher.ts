import { Api, GrammyError, HttpError } from 'grammy';
import type { Logger } from '../lib/logger.js';
import type { Store } from '../store/types.js';

/**
 * Delivers rendered SMS to every active OTP group, pacing per chat to stay under Telegram's
 * group flood limits (~20 msg/min).
 */
export class TelegramPublisher {
  private readonly api: Api;
  private readonly lastSent = new Map<number, number>();

  constructor(
    token: string,
    private readonly store: Store,
    private readonly logger: Logger,
    private readonly intervalMs = 3100,
  ) {
    this.api = new Api(token);
  }

  async activeChatIds(): Promise<number[]> {
    return (await this.store.otpChannels.listActive()).map((c) => c.chatId);
  }

  private async deactivate(chatId: number, reason: string): Promise<void> {
    this.logger.warn({ chatId, reason }, 'OTP group disabled');
    await this.store.otpChannels.setActive(chatId, false);
  }

  private async pace(chatId: number): Promise<void> {
    const wait = (this.lastSent.get(chatId) ?? 0) + this.intervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  async send(chatId: number, text: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.pace(chatId);
      try {
        await this.api.sendMessage(chatId, text, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
        this.lastSent.set(chatId, Date.now());
        return true;
      } catch (err) {
        if (err instanceof GrammyError) {
          if (err.error_code === 429) {
            const retryAfter = Number((err.parameters as { retry_after?: number } | undefined)?.retry_after ?? 3);
            this.logger.info({ chatId, retryAfter }, 'Telegram rate limit for OTP post; retrying');
            await new Promise((r) => setTimeout(r, (retryAfter + 0.5) * 1000));
            continue;
          }
          if (err.error_code === 403) {
            await this.deactivate(chatId, 'bot was removed or blocked');
            return false;
          }
          if (/chat not found/i.test(err.description)) {
            await this.deactivate(chatId, 'chat not found');
            return false;
          }
          this.logger.warn({ chatId, description: err.description }, 'Could not post OTP SMS');
          return false;
        }
        if (err instanceof HttpError) {
          this.logger.info({ chatId, err: err.message }, 'Network error posting OTP; retrying');
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        this.logger.warn({ chatId, err }, 'Unexpected OTP publish error');
        return false;
      }
    }
    return false;
  }

  /** Send to all active groups; returns how many accepted it. */
  async publish(text: string): Promise<number> {
    let delivered = 0;
    for (const chatId of await this.activeChatIds()) {
      if (await this.send(chatId, text)) delivered++;
    }
    return delivered;
  }
}
