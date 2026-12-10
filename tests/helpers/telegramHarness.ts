import type { Update, UserFromGetMe } from 'grammy/types';
import type { Services } from '../../src/domain/services.js';
import { silentLogger } from '../../src/lib/logger.js';
import { buildBot, type BotOptions } from '../../src/telegram/bot.js';

export interface ApiCall {
  method: string;
  payload: Record<string, any>;
}

const BOT_INFO = {
  id: 999,
  is_bot: true,
  first_name: 'Blue SMS',
  username: 'nmbpwrkbot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as unknown as UserFromGetMe;

export const GROUP = { id: -1001234567890, type: 'supergroup' as const, title: 'TechBlaze Number Panel' };

/** Runs updates through the real bot with all Bot API calls intercepted. */
export class Harness {
  readonly calls: ApiCall[] = [];
  /** Return a Telegram error for matching calls, e.g. to simulate a user who never started the bot. */
  failWhen: ((c: ApiCall) => { error_code: number; description: string } | null) | null = null;
  private nextMessageId = 5000;
  private updateId = 1;
  readonly bot;

  constructor(services: Services, opts: BotOptions = { user: true, admin: true, scope: 'test' }) {
    this.bot = buildBot('123456:TEST-TOKEN', { services, logger: silentLogger }, opts);
    this.bot.botInfo = BOT_INFO;
    this.bot.api.config.use(async (_prev, method, payload) => {
      const call = { method, payload: payload as Record<string, any> };
      this.calls.push(call);
      const failure = this.failWhen?.(call);
      if (failure) return { ok: false, ...failure } as any;
      if (method === 'sendMessage' || method === 'sendDocument') {
        const chatId = Number((payload as any).chat_id);
        return {
          ok: true,
          result: { message_id: ++this.nextMessageId, date: 0, chat: { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' }, text: (payload as any).text },
        } as any;
      }
      return { ok: true, result: true } as any;
    });
  }

  private user(id: number, username?: string) {
    return { id, is_bot: false, first_name: username ?? `User${id}`, username };
  }

  async send(from: { id: number; username?: string }, chat: { id: number; type: string; title?: string } | 'private', text: string) {
    const c = chat === 'private' ? { id: from.id, type: 'private', first_name: from.username ?? 'u' } : chat;
    const cmd = text.match(/^\/[\w@]+/)?.[0];
    const update = {
      update_id: this.updateId++,
      message: {
        message_id: ++this.nextMessageId,
        date: Math.floor(Date.now() / 1000),
        chat: c,
        from: this.user(from.id, from.username),
        text,
        entities: cmd ? [{ type: 'bot_command', offset: 0, length: cmd.length }] : undefined,
      },
    } as unknown as Update;
    await this.bot.handleUpdate(update);
    return update.message!.message_id;
  }

  async click(from: { id: number; username?: string }, chat: { id: number; type: string } | 'private', messageId: number, data: string) {
    const c = chat === 'private' ? { id: from.id, type: 'private', first_name: 'u' } : chat;
    const update = {
      update_id: this.updateId++,
      callback_query: {
        id: String(this.updateId),
        from: this.user(from.id, from.username),
        chat_instance: 'ci',
        data,
        message: { message_id: messageId, date: 0, chat: c, text: 'menu' },
      },
    } as unknown as Update;
    await this.bot.handleUpdate(update);
  }

  /** Text of messages sent or edited (most recent last). */
  texts(filter?: (c: ApiCall) => boolean): string[] {
    return this.calls
      .filter((c) => (c.method === 'sendMessage' || c.method === 'editMessageText') && (!filter || filter(c)))
      .map((c) => String(c.payload.text));
  }

  lastText(filter?: (c: ApiCall) => boolean): string {
    return this.texts(filter).at(-1) ?? '';
  }

  /** Inline buttons of the last sent/edited message. */
  lastButtons(): Array<{ text: string; callback_data?: string; url?: string }> {
    const call = [...this.calls].reverse().find((c) => (c.method === 'sendMessage' || c.method === 'editMessageText') && c.payload.reply_markup);
    return (call?.payload.reply_markup?.inline_keyboard ?? []).flat();
  }

  lastSentMessageId(): number {
    return this.nextMessageId;
  }

  documents(): Array<{ chatId: number; name: string; content: string; caption: string }> {
    return this.calls
      .filter((c) => c.method === 'sendDocument')
      .map((c) => ({
        chatId: Number(c.payload.chat_id),
        name: c.payload.document.filename,
        content: Buffer.from(c.payload.document.fileData).toString('utf8'),
        caption: c.payload.caption,
      }));
  }

  reset() {
    this.calls.length = 0;
  }
}
