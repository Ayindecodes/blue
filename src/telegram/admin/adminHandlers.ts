import { Composer } from 'grammy';
import { DomainError } from '../../lib/errors.js';
import { parseNumberLimit } from '../../domain/validation.js';
import { actorOf, isPrivate, type BotContext } from '../context.js';
import { describeError } from '../errors.js';
import { registerPayoutOtp } from './payoutOtpHandlers.js';
import type { TextRouter } from '../router.js';
import {
  adminsView,
  auditView,
  botStatusView,
  cancelKb,
  clientLimitView,
  clientProfileView,
  clientsView,
  confirmView,
  dashboardView,
  groupsView,
  hideAllRangesConfirmView,
  groupView,
  otpOverrideView,
  rangesView,
  rangeView,
  searchResultsView,
  settingView,
  type View,
} from './views.js';

const CLIENTS_PER_PAGE = 10;
const AUDIT_PER_PAGE = 8;

/**
 * Admin panel. Buttons are only a convenience: every operation goes through the domain services,
 * which check the caller's admin/owner role themselves.
 */
export function adminComposer(router: TextRouter): Composer<BotContext> {
  const c = new Composer<BotContext>();
  const conv = router.conversations;
  const s = (ctx: BotContext) => ctx.deps.services;

  /** Edits the current message (callbacks) or sends a new one (commands / text input). */
  async function show(ctx: BotContext, view: View) {
    const opts = { parse_mode: 'HTML' as const, reply_markup: view.kb, link_preview_options: { is_disabled: true } };
    if (ctx.callbackQuery?.message) {
      try {
        await ctx.editMessageText(view.text, opts);
        return;
      } catch (err) {
        if (String((err as Error).message).includes('message is not modified')) return;
      }
    }
    await ctx.reply(view.text, opts);
  }

  async function fail(ctx: BotContext, err: unknown) {
    const { text } = describeError(err, ctx.deps.logger, { flow: 'admin' });
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: text.replace(/<[^>]+>/g, '').slice(0, 190), show_alert: true }).catch(() => undefined);
    else await ctx.reply(text, { parse_mode: 'HTML' });
  }

  /** Wraps a handler: maps errors, and answers the callback unless the handler already did. */
  const handle =
    (fn: (ctx: BotContext) => Promise<void>) =>
    async (ctx: BotContext): Promise<void> => {
      let answered = false;
      if (ctx.callbackQuery) {
        const original = ctx.answerCallbackQuery.bind(ctx);
        ctx.answerCallbackQuery = (...args: Parameters<typeof original>) => {
          answered = true;
          return original(...args);
        };
      }
      try {
        await fn(ctx);
        if (ctx.callbackQuery && !answered) await ctx.answerCallbackQuery().catch(() => undefined);
      } catch (err) {
        await fail(ctx, err);
      }
    };

  // Defence in depth: non-admins get nothing from any admin callback.
  c.callbackQuery(/^ad:/, async (ctx, next) => {
    if (!(await s(ctx).auth.isAdmin(ctx.from.id))) {
      await ctx.answerCallbackQuery({ text: '⛔ Not authorized', show_alert: true });
      return;
    }
    await next();
  });

  const home = async (ctx: BotContext) => {
    await conv.clear(ctx.from!.id);
    await show(ctx, dashboardView(await s(ctx).dashboard.get(actorOf(ctx))));
  };

  c.command(['admin', 'settings'], async (ctx) => {
    if (!isPrivate(ctx)) return; // never render the panel in a group
    if (!(await s(ctx).auth.isAdmin(ctx.from!.id))) return; // stay silent for non-admins
    await handle(home)(ctx);
  });
  c.command('users', async (ctx) => {
    if (!isPrivate(ctx) || !(await s(ctx).auth.isAdmin(ctx.from!.id))) return;
    await handle(async (x) => show(x, clientsView(await s(x).accounts.list(actorOf(x), 0, CLIENTS_PER_PAGE), 0, CLIENTS_PER_PAGE)))(ctx);
  });
  c.command('ranges', async (ctx) => {
    if (!isPrivate(ctx) || !(await s(ctx).auth.isAdmin(ctx.from!.id))) return;
    await handle(async (x) => show(x, rangesView(await s(x).ranges.listForAdmin(actorOf(x)), 0)))(ctx);
  });

  // New client instances: the first user to send the one-time code becomes the owner.
  c.command('claim', async (ctx) => {
    if (!isPrivate(ctx) || !ctx.from) return;
    await ctx.deleteMessage().catch(() => undefined); // keep the code out of the chat history
    const limit = await s(ctx).coord.hit(`claim:${ctx.from.id}`, 5, 15 * 60_000);
    if (!limit.allowed) {
      await ctx.reply('⏳ Too many attempts. Please try again later.');
      return;
    }
    try {
      await s(ctx).auth.claimOwnership(actorOf(ctx), ctx.match.trim());
      await ctx.reply('👑 <b>You are now the owner of this bot.</b>\n\nSend /admin to open the admin panel.', { parse_mode: 'HTML' });
    } catch (err) {
      await ctx.reply(describeError(err, ctx.deps.logger, { flow: 'claim' }).text, { parse_mode: 'HTML' });
    }
  });

  c.callbackQuery('ad:home', handle(home));
  c.callbackQuery('ad:x', handle(home));

  // ─── Bot status ───────────────────────────────────────────────────────────
  c.callbackQuery('ad:bot', handle(async (ctx) => show(ctx, botStatusView((await s(ctx).settings.get()).botEnabled))));
  c.callbackQuery(
    /^ad:bot:(on|off)$/,
    handle(async (ctx) => {
      const settings = await s(ctx).settings.setBotEnabled(actorOf(ctx), ctx.match![1] === 'on');
      await show(ctx, botStatusView(settings.botEnabled));
    }),
  );

  // ─── Clients ──────────────────────────────────────────────────────────────
  c.callbackQuery(
    /^ad:cl:(\d+)$/,
    handle(async (ctx) => {
      const page = Number(ctx.match![1]);
      const list = await s(ctx).accounts.list(actorOf(ctx), page * CLIENTS_PER_PAGE, CLIENTS_PER_PAGE);
      await show(ctx, clientsView(list, page, CLIENTS_PER_PAGE));
    }),
  );
  c.callbackQuery(
    'ad:cs',
    handle(async (ctx) => {
      await s(ctx).auth.requireAdmin(actorOf(ctx));
      await conv.set(ctx.from!.id, { kind: 'admin_search' });
      await show(ctx, { text: '🔎 Send a Telegram @username, Telegram ID, website username or website user ID:', kb: cancelKb() });
    }),
  );
  router.on('admin_search', async (ctx, _state, text) => {
    try {
      const results = await s(ctx).accounts.search(actorOf(ctx), text);
      await conv.clear(ctx.from!.id);
      await show(ctx, searchResultsView(text, results));
    } catch (err) {
      await fail(ctx, err);
    }
  });

  const profile = (ctx: BotContext, tg: number, reconcile = false) => s(ctx).clients.profile(actorOf(ctx), tg, { reconcile });

  c.callbackQuery(/^ad:c:(\d+)$/, handle(async (ctx) => show(ctx, clientProfileView(await profile(ctx, Number(ctx.match![1]))))));
  c.callbackQuery(
    /^ad:c:(\d+):chk$/,
    handle(async (ctx) => {
      await ctx.answerCallbackQuery({ text: '⏳ Checking SMS on the panel (can take ~20s)...' }).catch(() => undefined);
      await show(ctx, clientProfileView(await profile(ctx, Number(ctx.match![1]), true)));
    }),
  );
  c.callbackQuery(/^ad:c:(\d+):otp$/, handle(async (ctx) => show(ctx, otpOverrideView(await profile(ctx, Number(ctx.match![1]))))));
  c.callbackQuery(
    /^ad:c:(\d+):otp:(none|once|always)$/,
    handle(async (ctx) => {
      const tg = Number(ctx.match![1]);
      const value = ctx.match![2] as 'none' | 'once' | 'always';
      await s(ctx).clients.setOtpOverride(actorOf(ctx), tg, value);
      const p = await profile(ctx, tg);
      await ctx
        .answerCallbackQuery({
          text: value === 'none' ? `🔒 OTP limit enforced for ${p.account.clientUsername}.` : `✅ OTP restriction removed for ${p.account.clientUsername}.`,
        })
        .catch(() => undefined);
      await show(ctx, clientProfileView(p));
    }),
  );
  c.callbackQuery(/^ad:c:(\d+):lim$/, handle(async (ctx) => show(ctx, clientLimitView(await profile(ctx, Number(ctx.match![1]))))));
  c.callbackQuery(
    /^ad:c:(\d+):lim:set$/,
    handle(async (ctx) => {
      const p = await profile(ctx, Number(ctx.match![1]));
      await conv.set(ctx.from!.id, { kind: 'admin_client_limit', telegramUserId: p.account.telegramUserId });
      await show(ctx, { text: `🔢 Send the number limit for <b>${p.account.clientUsername}</b> (1-500):`, kb: cancelKb() });
    }),
  );
  c.callbackQuery(
    /^ad:c:(\d+):lim:reset$/,
    handle(async (ctx) => {
      const tg = Number(ctx.match![1]);
      await s(ctx).clients.setNumberLimit(actorOf(ctx), tg, null);
      await show(ctx, clientProfileView(await profile(ctx, tg)));
    }),
  );
  router.on('admin_client_limit', async (ctx, state, text) => {
    try {
      const value = parseNumberLimit(text);
      await s(ctx).clients.setNumberLimit(actorOf(ctx), state.telegramUserId, value);
      await conv.clear(ctx.from!.id);
      const p = await profile(ctx, state.telegramUserId);
      await ctx.reply(`✅ Number limit for <b>${p.account.clientUsername}</b> set to ${value}.`, { parse_mode: 'HTML' });
      await show(ctx, clientProfileView(p));
    } catch (err) {
      await fail(ctx, err);
    }
  });
  c.callbackQuery(
    /^ad:c:(\d+):unl$/,
    handle(async (ctx) => {
      const p = await profile(ctx, Number(ctx.match![1]));
      await show(ctx, confirmView(`🔗 Unlink <b>${p.account.clientUsername}</b> from Telegram user <code>${p.account.telegramUserId}</code>?`, `ad:c:${p.account.telegramUserId}:unl!`, `ad:c:${p.account.telegramUserId}`));
    }),
  );
  c.callbackQuery(
    /^ad:c:(\d+):unl!$/,
    handle(async (ctx) => {
      const tg = Number(ctx.match![1]);
      await s(ctx).accounts.adminUnlink(actorOf(ctx), tg);
      await show(ctx, clientProfileView(await profile(ctx, tg)));
    }),
  );
  c.callbackQuery(
    /^ad:c:(\d+):(sus|uns)$/,
    handle(async (ctx) => {
      const tg = Number(ctx.match![1]);
      await s(ctx).accounts.setSuspended(actorOf(ctx), tg, ctx.match![2] === 'sus');
      await show(ctx, clientProfileView(await profile(ctx, tg)));
    }),
  );

  // ─── Ranges ───────────────────────────────────────────────────────────────
  c.callbackQuery(/^ad:rg:(\d+)$/, handle(async (ctx) => show(ctx, rangesView(await s(ctx).ranges.listForAdmin(actorOf(ctx)), Number(ctx.match![1])))));
  c.callbackQuery(/^ad:r:(\d+)$/, handle(async (ctx) => show(ctx, rangeView(await s(ctx).ranges.getForAdmin(actorOf(ctx), Number(ctx.match![1]))))));

  // 🔄 Refresh: reload ranges and stock straight from the panel (picks up newly added ranges).
  c.callbackQuery(
    /^ad:rgr:(\d+)$/,
    handle(async (ctx) => {
      const ranges = await s(ctx).ranges.refreshFromPanel(actorOf(ctx));
      await ctx.answerCallbackQuery({ text: `🔄 Reloaded from the panel: ${ranges.length} ranges` }).catch(() => undefined);
      await show(ctx, rangesView(ranges, Number(ctx.match![1])));
    }),
  );

  // Checklist: tap a range to show/hide it for clients.
  c.callbackQuery(
    /^ad:rt:(\d+):(\d+)$/,
    handle(async (ctx) => {
      const actor = actorOf(ctx);
      const range = await s(ctx).ranges.getForAdmin(actor, Number(ctx.match![1]));
      const updated = await s(ctx).ranges.setEnabled(actor, range.id, !range.enabled);
      await ctx
        .answerCallbackQuery({ text: updated.enabled ? `✅ ${updated.name} is now shown to clients` : `⬜ ${updated.name} is now hidden from clients` })
        .catch(() => undefined);
      await show(ctx, rangesView(await s(ctx).ranges.listForAdmin(actor), Number(ctx.match![2])));
    }),
  );
  c.callbackQuery(
    /^ad:rall:on:(\d+)$/,
    handle(async (ctx) => {
      const actor = actorOf(ctx);
      const changed = await s(ctx).ranges.setEnabledForAll(actor, true);
      await ctx.answerCallbackQuery({ text: `✅ All ranges shown to clients (${changed} changed)` }).catch(() => undefined);
      await show(ctx, rangesView(await s(ctx).ranges.listForAdmin(actor), Number(ctx.match![1])));
    }),
  );
  c.callbackQuery(
    /^ad:rall:off:(\d+)$/,
    handle(async (ctx) => {
      await s(ctx).auth.requireAdmin(actorOf(ctx));
      await show(ctx, hideAllRangesConfirmView(Number(ctx.match![1])));
    }),
  );
  c.callbackQuery(
    /^ad:rall:off!:(\d+)$/,
    handle(async (ctx) => {
      const actor = actorOf(ctx);
      const changed = await s(ctx).ranges.setEnabledForAll(actor, false);
      await ctx.answerCallbackQuery({ text: `⬜ All ranges hidden from clients (${changed} changed)` }).catch(() => undefined);
      await show(ctx, rangesView(await s(ctx).ranges.listForAdmin(actor), Number(ctx.match![1])));
    }),
  );
  c.callbackQuery(
    /^ad:r:(\d+):(on|off)$/,
    handle(async (ctx) => show(ctx, rangeView(await s(ctx).ranges.setEnabled(actorOf(ctx), Number(ctx.match![1]), ctx.match![2] === 'on')))),
  );
  c.callbackQuery(
    /^ad:r:(\d+):payr$/,
    handle(async (ctx) => show(ctx, rangeView(await s(ctx).ranges.setPayout(actorOf(ctx), Number(ctx.match![1]), null)))),
  );
  // ─── Number limit (change → confirm) ──────────────────────────────────────
  c.callbackQuery(
    'ad:lim',
    handle(async (ctx) => {
      const st = await s(ctx).settings.get();
      await show(ctx, settingView('🔢 <b>Number Limit</b>', `${st.numbersPerAdd} numbers per add`, 'Per-client limits are set from 👥 Clients.', 'ad:lim:chg'));
    }),
  );
  c.callbackQuery(
    'ad:lim:chg',
    handle(async (ctx) => {
      await s(ctx).auth.requireAdmin(actorOf(ctx));
      await conv.set(ctx.from!.id, { kind: 'admin_number_limit' });
      await show(ctx, { text: '🔢 Send the new number of numbers per add (1-500):', kb: cancelKb() });
    }),
  );

  router.on('admin_number_limit', async (ctx, _st, text) => {
    try {
      const value = parseNumberLimit(text);
      const current = (await s(ctx).settings.get()).numbersPerAdd;
      await conv.set(ctx.from!.id, { kind: 'confirm_number_limit', value });
      await show(ctx, confirmView(`Change numbers per add from <b>${current}</b> to <b>${value}</b>?`, 'ad:lim:ok', 'ad:lim'));
    } catch (err) {
      await fail(ctx, err);
    }
  });
  // The confirmed value lives in server-side state, not in the button.
  c.callbackQuery(
    'ad:lim:ok',
    handle(async (ctx) => {
      const state = await conv.get(ctx.from!.id);
      if (state?.kind !== 'confirm_number_limit') throw new DomainError('SESSION_EXPIRED');
      await s(ctx).settings.setNumbersPerAdd(actorOf(ctx), state.value);
      await conv.clear(ctx.from!.id);
      await ctx.answerCallbackQuery({ text: '✅ Saved' }).catch(() => undefined);
      await home(ctx);
    }),
  );

  registerPayoutOtp(c, router, { show, fail, handle });

  // ─── Admins ───────────────────────────────────────────────────────────────
  const adminsScreen = async (ctx: BotContext) => {
    const actor = actorOf(ctx);
    await show(ctx, adminsView(await s(ctx).auth.listAdmins(actor), s(ctx).auth.isOwner(actor.id)));
  };
  c.callbackQuery('ad:adm', handle(adminsScreen));
  c.callbackQuery(
    'ad:adm:add',
    handle(async (ctx) => {
      await s(ctx).auth.requireOwner(actorOf(ctx));
      await conv.set(ctx.from!.id, { kind: 'admin_add_admin' });
      await show(ctx, {
        text: '➕ <b>Add Admin</b>\n\nSend the new admin\'s numeric Telegram ID, forward any message from them, or send the @username of a linked user.',
        kb: cancelKb(),
      });
    }),
  );
  router.on('admin_add_admin', async (ctx, _st, text) => {
    try {
      const actor = actorOf(ctx);
      await s(ctx).auth.requireOwner(actor);
      let target: { telegramUserId: number; username: string | null } | null = null;
      const origin = ctx.msg?.forward_origin;
      if (origin?.type === 'user') target = { telegramUserId: origin.sender_user.id, username: origin.sender_user.username ?? null };
      else if (/^\d{5,}$/.test(text.trim())) target = { telegramUserId: Number(text.trim()), username: null };
      else if (text.trim().startsWith('@')) {
        const match = (await s(ctx).store.accounts.search(text.trim(), 5)).find(
          (a) => a.telegramUsername?.toLowerCase() === text.trim().slice(1).toLowerCase(),
        );
        if (match) target = { telegramUserId: match.telegramUserId, username: match.telegramUsername };
      }
      if (!target) throw new DomainError('INVALID_INPUT', 'Could not identify that user. Send their numeric Telegram ID or forward a message from them.');
      await s(ctx).auth.addAdmin(actor, target);
      await conv.clear(ctx.from!.id);
      await ctx.reply(`✅ <code>${target.telegramUserId}</code> is now an admin.`, { parse_mode: 'HTML' });
      await adminsScreen(ctx);
    } catch (err) {
      await fail(ctx, err);
    }
  });
  c.callbackQuery(
    /^ad:adm:rm:(\d+)$/,
    handle(async (ctx) => {
      await s(ctx).auth.requireOwner(actorOf(ctx));
      await show(ctx, confirmView(`Remove admin <code>${ctx.match![1]}</code>?`, `ad:adm:rm!:${ctx.match![1]}`, 'ad:adm'));
    }),
  );
  c.callbackQuery(
    /^ad:adm:rm!:(\d+)$/,
    handle(async (ctx) => {
      await s(ctx).auth.removeAdmin(actorOf(ctx), Number(ctx.match![1]));
      await adminsScreen(ctx);
    }),
  );

  // ─── Groups ───────────────────────────────────────────────────────────────
  c.callbackQuery('ad:grp', handle(async (ctx) => show(ctx, groupsView(await s(ctx).groups.list(actorOf(ctx))))));
  c.callbackQuery(
    /^ad:g:(-?\d+)$/,
    handle(async (ctx) => {
      const g = (await s(ctx).groups.list(actorOf(ctx))).find((x) => x.chatId === Number(ctx.match![1]));
      if (!g) throw new DomainError('NOT_FOUND');
      await show(ctx, groupView(g));
    }),
  );
  c.callbackQuery(
    /^ad:g:(-?\d+):(on|off)$/,
    handle(async (ctx) => show(ctx, groupView(await s(ctx).groups.setEnabled(actorOf(ctx), Number(ctx.match![1]), ctx.match![2] === 'on')))),
  );
  c.callbackQuery(
    /^ad:g:(-?\d+):rm$/,
    handle(async (ctx) => {
      await s(ctx).groups.remove(actorOf(ctx), Number(ctx.match![1]));
      await show(ctx, groupsView(await s(ctx).groups.list(actorOf(ctx))));
    }),
  );

  // ─── Audit log ────────────────────────────────────────────────────────────
  c.callbackQuery(
    /^ad:aud:(\d+)$/,
    handle(async (ctx) => {
      await s(ctx).auth.requireAdmin(actorOf(ctx));
      const page = Number(ctx.match![1]);
      await show(ctx, auditView(await s(ctx).audit.list(page * AUDIT_PER_PAGE, AUDIT_PER_PAGE), page, AUDIT_PER_PAGE));
    }),
  );

  return c;
}
