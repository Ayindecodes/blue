import { randomBytes } from 'node:crypto';
import { Composer, InlineKeyboard } from 'grammy';
import { isDomainError } from '../../lib/errors.js';
import type { RangeView } from '../../domain/ranges.js';
import { actorOf, isGroup, isPrivate, type BotContext } from '../context.js';
import { LINK_TTL_MS } from '../conversation.js';
import { deliverNumbers } from '../delivery.js';
import { describeError } from '../errors.js';
import { addPager, cb, paginate } from '../keyboards.js';
import type { TextRouter } from '../router.js';
import { T, brand, errorText, esc } from '../texts.js';

const MENU_TTL_MS = 15 * 60_000;
const RANGES_PER_PAGE = 8;

/** Server-side state of one `/add` range menu. Callback data only carries the opaque nonce. */
interface RangeMenu {
  userId: number;
  chatId: number;
  messageId: number;
  account: string;
  quantity: number;
  done: boolean;
}

const menuKey = (nonce: string) => `menu:${nonce}`;

export const linkUrl = (botUsername: string, payload = 'link') => `https://t.me/${botUsername}?start=${payload}`;

function rangeMenuMarkup(nonce: string, ranges: RangeView[], page: number): InlineKeyboard {
  const slice = paginate(ranges, page, RANGES_PER_PAGE);
  const kb = new InlineKeyboard();
  for (const r of slice.items) kb.text(r.name, cb('a', nonce, r.id)).row();
  addPager(kb, slice.page, slice.pages, (p) => cb('ap', nonce, p));
  kb.row().text('❌ Cancel', cb('ax', nonce));
  return kb;
}

export function userComposer(router: TextRouter): Composer<BotContext> {
  const c = new Composer<BotContext>();
  const conv = router.conversations;

  // ─── Linking (private chat) ──────────────────────────────────────────────

  async function startLink(ctx: BotContext) {
    const { services } = ctx.deps;
    const existing = await services.accounts.findByTelegramId(ctx.from!.id);
    await conv.set(ctx.from!.id, { kind: 'link_username' }, LINK_TTL_MS);
    const intro = existing?.status === 'active' ? `${T.alreadyLinked(existing.clientUsername)}\n\n` : '';
    await ctx.reply(intro + T.linkStart, { parse_mode: 'HTML', reply_markup: new InlineKeyboard().text('❌ Cancel', 'lk:x') });
  }

  async function replyOpenDm(ctx: BotContext) {
    await ctx.reply(T.openDmToLink, {
      reply_markup: new InlineKeyboard().url(T.linkButton, linkUrl(ctx.me.username)),
      reply_parameters: ctx.msg ? { message_id: ctx.msg.message_id, allow_sending_without_reply: true } : undefined,
    });
  }

  c.command('start', async (ctx) => {
    if (!isPrivate(ctx)) return;
    const payload = ctx.match.trim();
    if (payload === 'link') return startLink(ctx);
    if (payload === 'mynumbers') return sendLatest(ctx);
    const account = await ctx.deps.services.accounts.findByTelegramId(ctx.from!.id);
    if (account?.status === 'active') {
      await ctx.reply(`${T.welcome}\n\n${T.account(account.clientUsername, account.telegramUsername, account.linkedAt)}\n\nUse /add in the group to request numbers.`, {
        parse_mode: 'HTML',
      });
    } else {
      await ctx.reply(`${T.welcome}\n\nLink your ${esc(brand())} account to start requesting numbers.`, {
        parse_mode: 'HTML',
        reply_markup: new InlineKeyboard().text(T.linkButton, 'lk:s'),
      });
    }
  });

  c.command('link', (ctx) => (isPrivate(ctx) ? startLink(ctx) : replyOpenDm(ctx)));
  c.callbackQuery(['lk:s', 'lk:r'], async (ctx) => {
    await ctx.answerCallbackQuery();
    if (isPrivate(ctx)) await startLink(ctx);
  });
  c.callbackQuery('lk:x', async (ctx) => {
    await conv.clear(ctx.from.id);
    await ctx.answerCallbackQuery(T.linkCancelled);
    await ctx.editMessageText(T.linkCancelled).catch(() => undefined);
  });

  router.on('link_username', async (ctx, _state, text) => {
    const username = text.trim();
    if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) {
      await ctx.reply(`❌ That does not look like a ${brand()} username. Please enter your username:`);
      return;
    }
    await conv.set(ctx.from!.id, { kind: 'link_password', username }, LINK_TTL_MS);
    await ctx.reply(T.askPassword, { parse_mode: 'HTML', reply_markup: new InlineKeyboard().text('❌ Cancel', 'lk:x') });
  });

  router.on('link_password', async (ctx, state, password) => {
    const { services, logger } = ctx.deps;
    // Clear state and remove the password from the chat before doing anything else.
    await conv.clear(ctx.from!.id);
    await ctx.deleteMessage().catch(() => undefined);
    const status = await ctx.reply(T.verifying);
    const edit = (text: string, kb?: InlineKeyboard) =>
      ctx.api.editMessageText(status.chat.id, status.message_id, text, { parse_mode: 'HTML', reply_markup: kb }).catch(() => undefined);
    try {
      const { client } = await services.accounts.linkWithCredentials(actorOf(ctx), state.username, password);
      await edit(T.linked(client.username));
    } catch (err) {
      const { text } = describeError(err, logger, { flow: 'link' });
      await edit(text, new InlineKeyboard().text('🔄 Try again', 'lk:r'));
    }
  });

  c.command('cancel', async (ctx) => {
    if (!ctx.from) return;
    await conv.clear(ctx.from.id);
    await ctx.reply(T.cancelled);
  });

  // ─── Account ──────────────────────────────────────────────────────────────

  c.command('account', async (ctx) => {
    const account = await ctx.deps.services.accounts.findByTelegramId(ctx.from!.id);
    if (!account || account.status !== 'active') {
      const text = account?.status === 'suspended' ? errorText('USER_SUSPENDED') : T.notLinked;
      await ctx.reply(text, {
        reply_markup: account?.status === 'suspended' ? undefined : new InlineKeyboard().url(T.linkButton, linkUrl(ctx.me.username)),
      });
      return;
    }
    await ctx.reply(T.account(account.clientUsername, account.telegramUsername, account.linkedAt), { parse_mode: 'HTML' });
  });

  c.command('unlink', async (ctx) => {
    if (!isPrivate(ctx)) return;
    try {
      await ctx.deps.services.accounts.unlinkSelf(actorOf(ctx));
      await ctx.reply(T.unlinked);
    } catch (err) {
      await ctx.reply(describeError(err, ctx.deps.logger).text, { parse_mode: 'HTML' });
    }
  });

  c.command('help', (ctx) => ctx.reply(T.help, { parse_mode: 'HTML' }));

  // ─── Numbers ──────────────────────────────────────────────────────────────

  async function sendLatest(ctx: BotContext) {
    const { services, logger } = ctx.deps;
    const latest = await services.allocations.latestForUser(ctx.from!.id);
    if (!latest) {
      await ctx.reply(T.noBatch);
      return;
    }
    const delivered = await deliverNumbers(ctx.api, ctx.from!.id, latest, latest.source === 'dry_run', logger);
    if (!delivered) await ctx.reply(errorText('DM_UNAVAILABLE'));
  }

  c.command('mynumbers', async (ctx) => {
    if (!isPrivate(ctx)) {
      await ctx.reply('📄 Send /mynumbers to me in a private chat.', {
        reply_markup: new InlineKeyboard().url('Open chat', linkUrl(ctx.me.username, 'mynumbers')),
      });
      return;
    }
    await sendLatest(ctx);
  });

  c.command('add', async (ctx) => {
    const { services, logger } = ctx.deps;
    if (isPrivate(ctx)) {
      await ctx.reply(T.groupOnly);
      return;
    }
    if (!isGroup(ctx) || !ctx.from) return;
    const replyTo = { message_id: ctx.msg.message_id, allow_sending_without_reply: true };
    if (!(await services.groups.isAllowed(ctx.chat.id))) {
      await ctx.reply(errorText('GROUP_NOT_ALLOWED'), { reply_parameters: replyTo });
      return;
    }
    // Per-Telegram-user rate limit (TTL window) — never confuse with panel HTTP 429.
    const limit = services.config.userAddRateLimit ?? 5;
    const windowMs = services.config.userAddRateWindowMs ?? 60_000;
    const rl = await services.coord.hit(`add:${ctx.from.id}`, limit, windowMs);
    if (!rl.allowed) {
      await ctx.reply(errorText('RATE_LIMITED', { retryAfterMs: rl.retryAfterMs }), { reply_parameters: replyTo });
      return;
    }

    const status = await ctx.reply(T.checking, { reply_parameters: replyTo });
    const edit = (text: string, kb?: InlineKeyboard) =>
      ctx.api.editMessageText(status.chat.id, status.message_id, text, { parse_mode: 'HTML', reply_markup: kb }).catch(() => undefined);
    try {
      const actor = actorOf(ctx);
      const eligibility = await services.allocations.checkEligibility(actor);
      const ranges = await services.ranges.listForUsers();
      if (ranges.length === 0) {
        await edit(T.noRanges(eligibility.client.username));
        return;
      }
      const nonce = randomBytes(6).toString('base64url');
      const menu: RangeMenu = {
        userId: ctx.from.id,
        chatId: ctx.chat.id,
        messageId: status.message_id,
        account: eligibility.client.username,
        quantity: eligibility.quantity,
        done: false,
      };
      await services.coord.setJson(menuKey(nonce), menu, MENU_TTL_MS);
      await edit(T.selectRange(menu.account, menu.quantity), rangeMenuMarkup(nonce, ranges, 0));
    } catch (err) {
      const { text } = describeError(err, logger, { flow: 'add', userId: ctx.from.id });
      const kb = isDomainError(err, 'NOT_LINKED') ? new InlineKeyboard().url(T.linkButton, linkUrl(ctx.me.username)) : undefined;
      await edit(text, kb);
    }
  });

  /** Loads a menu and checks it belongs to the user pressing the button. */
  async function loadMenu(ctx: BotContext, nonce: string): Promise<RangeMenu | null> {
    const menu = await ctx.deps.services.coord.getJson<RangeMenu>(menuKey(nonce));
    if (!menu) {
      await ctx.answerCallbackQuery({ text: T.menuExpired, show_alert: true });
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
      return null;
    }
    if (menu.userId !== ctx.from!.id) {
      await ctx.answerCallbackQuery({ text: T.notYourMenu, show_alert: true });
      return null;
    }
    if (menu.done) {
      await ctx.answerCallbackQuery({ text: T.menuDone });
      return null;
    }
    return menu;
  }

  c.callbackQuery(/^ap:([\w-]+):(\d+)$/, async (ctx) => {
    const menu = await loadMenu(ctx, ctx.match[1]!);
    if (!menu) return;
    await ctx.answerCallbackQuery();
    const ranges = await ctx.deps.services.ranges.listForUsers().catch(() => []);
    await ctx
      .editMessageText(T.selectRange(menu.account, menu.quantity), {
        parse_mode: 'HTML',
        reply_markup: rangeMenuMarkup(ctx.match[1]!, ranges, Number(ctx.match[2])),
      })
      .catch(() => undefined);
  });

  c.callbackQuery(/^ax:([\w-]+)$/, async (ctx) => {
    const nonce = ctx.match[1]!;
    const menu = await loadMenu(ctx, nonce);
    if (!menu) return;
    await ctx.deps.services.coord.del(menuKey(nonce));
    await ctx.answerCallbackQuery(T.cancelled);
    await ctx.deleteMessage().catch(() => ctx.editMessageText(T.cancelled).catch(() => undefined));
  });

  c.callbackQuery(/^a:([\w-]+):(\d+)$/, async (ctx) => {
    const { services, logger } = ctx.deps;
    const nonce = ctx.match[1]!;
    const rangeId = Number(ctx.match[2]);
    const menu = await loadMenu(ctx, nonce);
    if (!menu) return;

    // Fast path against double clicks; the allocation service is idempotent as well.
    const busyKey = `${menuKey(nonce)}:busy`;
    if (!(await services.coord.setIfAbsent(busyKey, '1', 120_000))) {
      await ctx.answerCallbackQuery({ text: '⏳ Already processing...' });
      return;
    }
    await ctx.answerCallbackQuery({ text: '⏳ Processing...' });
    await ctx.editMessageText(T.processing).catch(() => undefined);

    try {
      const result = await services.allocations.allocate(actorOf(ctx), rangeId, `tg:${nonce}`);
      await services.coord.setJson(menuKey(nonce), { ...menu, done: true }, MENU_TTL_MS);
      const { allocation } = result;
      const delivered = result.duplicate ? true : await deliverNumbers(ctx.api, menu.userId, allocation, result.dryRun, logger);
      await ctx
        .editMessageText(T.added(menu.account, allocation.rangeName ?? '', allocation.allocated, result.requested, delivered, result.dryRun), {
          parse_mode: 'HTML',
          reply_markup: delivered ? undefined : new InlineKeyboard().url('📄 Get my file', linkUrl(ctx.me.username, 'mynumbers')),
        })
        .catch(() => undefined);
    } catch (err) {
      const { code, text } = describeError(err, logger, { flow: 'allocate', userId: menu.userId, rangeId });
      // Range-specific problems: let the user pick another range from a fresh list.
      if (['RANGE_EXHAUSTED', 'RANGE_UNAVAILABLE'].includes(code)) {
        const ranges = await services.ranges.listForUsers().catch(() => []);
        if (ranges.length > 0) {
          await ctx
            .editMessageText(`${text}\n\n${T.selectRange(menu.account, menu.quantity)}`, {
              parse_mode: 'HTML',
              reply_markup: rangeMenuMarkup(nonce, ranges, 0),
            })
            .catch(() => undefined);
          return;
        }
      }
      await ctx.editMessageText(text, { parse_mode: 'HTML' }).catch(() => undefined);
    } finally {
      await services.coord.del(busyKey);
    }
  });

  c.callbackQuery('noop', (ctx) => ctx.answerCallbackQuery());

  return c;
}
