import type { Composer } from 'grammy';
import { DomainError } from '../../lib/errors.js';
import { parseOtpGate, parsePayout } from '../../domain/validation.js';
import { actorOf, type BotContext } from '../context.js';
import type { ConversationState } from '../conversation.js';
import type { TextRouter } from '../router.js';
import {
  INVALID_OTP_LIMIT_TEXT,
  INVALID_PAYOUT_TEXT,
  otpClientConfirmView,
  otpClientDoneView,
  otpClientSelectView,
  otpLimitDoneView,
  otpLimitPromptView,
  otpMenuView,
  otpRemoveAllConfirmView,
  otpRemoveAllDoneView,
  payoutAllDoneView,
  payoutAllPromptView,
  payoutMenuView,
  payoutRangeDoneView,
  payoutRangePromptView,
  payoutRangeSelectView,
  payoutRulePromptView,
  payoutRulesView,
  INVALID_RULE_TEXT,
} from './payoutOtpViews.js';
import type { View } from './views.js';

export interface AdminHelpers {
  show: (ctx: BotContext, view: View) => Promise<void>;
  fail: (ctx: BotContext, err: unknown) => Promise<void>;
  handle: (fn: (ctx: BotContext) => Promise<void>) => (ctx: BotContext) => Promise<void>;
}

/**
 * 💰 Payout and 🔐 OTP Limit menus. Each step has its own conversation state, so a typed value can
 * only ever be applied by the operation that asked for it, and confirm buttons only act when the
 * admin is still on the matching confirmation step.
 */
export function registerPayoutOtp(c: Composer<BotContext>, router: TextRouter, { show, fail, handle }: AdminHelpers): void {
  const conv = router.conversations;
  const s = (ctx: BotContext) => ctx.deps.services;
  const setState = (ctx: BotContext, state: ConversationState) => conv.set(ctx.from!.id, state);

  /** Requires the admin to be on a given step; otherwise the button is stale (or forged). */
  async function expectState<K extends ConversationState['kind']>(ctx: BotContext, kind: K): Promise<Extract<ConversationState, { kind: K }>> {
    const state = await conv.get(ctx.from!.id);
    if (state?.kind !== kind) throw new DomainError('SESSION_EXPIRED');
    return state as Extract<ConversationState, { kind: K }>;
  }

  // ─── 💰 Payout ────────────────────────────────────────────────────────────

  async function payoutMenu(ctx: BotContext) {
    await s(ctx).auth.requireAdmin(actorOf(ctx));
    await setState(ctx, { kind: 'payout_menu' });
    const [settings, configs] = await Promise.all([s(ctx).settings.get(), s(ctx).store.ranges.list()]);
    const rules = [...settings.payoutRules].sort((a, b) => a.agentPayout - b.agentPayout);
    await show(ctx, payoutMenuView(settings.defaultPayout, configs.filter((r) => r.payout !== null).length, rules));
  }
  c.callbackQuery('ad:pay', handle(payoutMenu));

  c.callbackQuery(
    'ad:pay:all',
    handle(async (ctx) => {
      await s(ctx).auth.requireAdmin(actorOf(ctx));
      const [settings, configs] = await Promise.all([s(ctx).settings.get(), s(ctx).store.ranges.list()]);
      await setState(ctx, { kind: 'payout_all_input' });
      await show(ctx, payoutAllPromptView(settings.defaultPayout, configs.filter((r) => r.payout !== null).length, settings.payoutRules.length));
    }),
  );

  // ─── 📐 Payout rules: client payout by the agent's payout ────────────────
  async function rulesScreen(ctx: BotContext) {
    const actor = actorOf(ctx);
    const rules = await s(ctx).ranges.listPayoutRules(actor);
    const coverage = new Map<number, number>();
    try {
      for (const r of await s(ctx).ranges.listForAdmin(actor)) {
        if (r.payoutSource !== 'rule' || r.agentPayout === null) continue;
        const rule = rules.find((x) => Math.abs(x.agentPayout - r.agentPayout!) < 1e-9);
        if (rule) coverage.set(rule.agentPayout, (coverage.get(rule.agentPayout) ?? 0) + 1);
      }
    } catch {
      // counts are informational; the rules themselves still show if the panel is slow
    }
    await setState(ctx, { kind: 'payout_menu' });
    await show(ctx, payoutRulesView(rules, coverage));
  }
  c.callbackQuery('ad:pay:rules', handle(rulesScreen));

  c.callbackQuery(
    'ad:pay:rule:add',
    handle(async (ctx) => {
      await s(ctx).auth.requireAdmin(actorOf(ctx));
      await setState(ctx, { kind: 'payout_rule_input' });
      await show(ctx, payoutRulePromptView());
    }),
  );

  router.on('payout_rule_input', async (ctx, _state, text) => {
    const parts = text.trim().split(/\s*(?:->|→|=|\s)\s*/).filter(Boolean);
    let agent: number;
    let client: number;
    try {
      if (parts.length !== 2) throw new Error('two values expected');
      agent = parsePayout(parts[0]!);
      client = parsePayout(parts[1]!);
    } catch {
      await ctx.reply(INVALID_RULE_TEXT, { parse_mode: 'HTML' });
      return;
    }
    try {
      await s(ctx).ranges.setPayoutRule(actorOf(ctx), agent, client);
      await ctx.reply(`✅ <b>Rule saved.</b>\n\nRanges that pay you <b>${parts[0]}</b> now pay clients <b>${parts[1]}</b>.`, { parse_mode: 'HTML' });
      await rulesScreen(ctx);
    } catch (err) {
      await fail(ctx, err);
    }
  });

  c.callbackQuery(
    /^ad:pay:rule:rm:([\d.]+)$/,
    handle(async (ctx) => {
      await s(ctx).ranges.removePayoutRule(actorOf(ctx), Number(ctx.match![1]));
      await ctx.answerCallbackQuery({ text: `🗑 Rule for your payout ${ctx.match![1]} removed` }).catch(() => undefined);
      await rulesScreen(ctx);
    }),
  );

  router.on('payout_all_input', async (ctx, _state, text) => {
    let value: number;
    try {
      value = parsePayout(text);
    } catch {
      await ctx.reply(INVALID_PAYOUT_TEXT, { parse_mode: 'HTML' }); // stay in the same step
      return;
    }
    try {
      const result = await s(ctx).ranges.setPayoutForAll(actorOf(ctx), value);
      await setState(ctx, { kind: 'payout_menu' });
      await show(ctx, payoutAllDoneView(result.payout, result.clearedRanges));
    } catch (err) {
      await fail(ctx, err);
    }
  });

  c.callbackQuery(
    /^ad:pay:rg:(\d+)$/,
    handle(async (ctx) => {
      const page = Number(ctx.match![1]);
      const ranges = await s(ctx).ranges.listForAdmin(actorOf(ctx));
      await setState(ctx, { kind: 'payout_range_select', page });
      await show(ctx, payoutRangeSelectView(ranges, page));
    }),
  );

  const promptRange = (from: 'payout' | 'ranges') =>
    handle(async (ctx) => {
      const range = await s(ctx).ranges.getForAdmin(actorOf(ctx), Number(ctx.match![1]));
      await setState(ctx, { kind: 'payout_range_input', rangeId: range.id, from });
      await show(ctx, payoutRangePromptView(range, from));
    });
  c.callbackQuery(/^ad:pay:r:(\d+)$/, promptRange('payout'));
  // "💰 Change Payout" on a range opened from 📱 Ranges uses the same step.
  c.callbackQuery(/^ad:r:(\d+):pay$/, promptRange('ranges'));

  router.on('payout_range_input', async (ctx, state, text) => {
    let value: number;
    try {
      value = parsePayout(text);
    } catch {
      await ctx.reply(INVALID_PAYOUT_TEXT, { parse_mode: 'HTML' });
      return;
    }
    try {
      // Only this range is changed; the default and every other range keep their payout.
      const range = await s(ctx).ranges.setPayout(actorOf(ctx), state.rangeId, value);
      await setState(ctx, state.from === 'ranges' ? { kind: 'payout_menu' } : { kind: 'payout_range_select', page: 0 });
      await show(ctx, payoutRangeDoneView(range, value, state.from));
    } catch (err) {
      await fail(ctx, err);
    }
  });

  // ─── 🔐 OTP Limit ─────────────────────────────────────────────────────────

  async function otpMenu(ctx: BotContext) {
    await s(ctx).auth.requireAdmin(actorOf(ctx));
    await setState(ctx, { kind: 'otp_menu' });
    const settings = await s(ctx).settings.get();
    await show(ctx, otpMenuView(settings.otpGate, settings.otpUnlockAllAt));
  }
  c.callbackQuery('ad:otp', handle(otpMenu));

  c.callbackQuery(
    'ad:otp:set',
    handle(async (ctx) => {
      await s(ctx).auth.requireAdmin(actorOf(ctx));
      await setState(ctx, { kind: 'otp_limit_input' });
      await show(ctx, otpLimitPromptView((await s(ctx).settings.get()).otpGate));
    }),
  );

  router.on('otp_limit_input', async (ctx, _state, text) => {
    let value: number;
    try {
      value = parseOtpGate(text);
    } catch {
      await ctx.reply(INVALID_OTP_LIMIT_TEXT, { parse_mode: 'HTML' });
      return;
    }
    try {
      const settings = await s(ctx).settings.setOtpGate(actorOf(ctx), value);
      await setState(ctx, { kind: 'otp_menu' });
      await show(ctx, otpLimitDoneView(settings.otpGate));
    } catch (err) {
      await fail(ctx, err);
    }
  });

  c.callbackQuery(
    'ad:otp:all',
    handle(async (ctx) => {
      await s(ctx).auth.requireAdmin(actorOf(ctx));
      await setState(ctx, { kind: 'otp_remove_all_confirm' });
      await show(ctx, otpRemoveAllConfirmView());
    }),
  );

  c.callbackQuery(
    'ad:otp:all:ok',
    handle(async (ctx) => {
      await expectState(ctx, 'otp_remove_all_confirm');
      const settings = await s(ctx).settings.removeOtpLimitForAll(actorOf(ctx));
      await setState(ctx, { kind: 'otp_menu' });
      await show(ctx, otpRemoveAllDoneView(settings.otpGate));
    }),
  );

  async function clientList(ctx: BotContext, page: number, query: string | null) {
    const clients = await s(ctx).clients.listPanelClients(actorOf(ctx), query ?? undefined);
    await setState(ctx, { kind: 'otp_remove_client_select', page, query });
    await show(ctx, otpClientSelectView(clients, page, query));
  }

  /** Page and search of the client list the admin came from (kept while confirming). */
  async function listPosition(ctx: BotContext): Promise<{ page: number; query: string | null }> {
    const state = await conv.get(ctx.from!.id);
    if (state?.kind === 'otp_remove_client_select' || state?.kind === 'otp_remove_client_confirm') {
      return { page: state.page, query: state.query };
    }
    return { page: 0, query: null };
  }

  c.callbackQuery(
    /^ad:otp:cl:(\d+)(:x)?$/,
    handle(async (ctx) => {
      const clear = Boolean(ctx.match![2]);
      const { query } = clear ? { query: null } : await listPosition(ctx);
      await clientList(ctx, clear ? 0 : Number(ctx.match![1]), query);
    }),
  );
  c.callbackQuery(
    'ad:otp:cl:back',
    handle(async (ctx) => {
      const { page, query } = await listPosition(ctx);
      await clientList(ctx, page, query);
    }),
  );

  router.on('otp_remove_client_select', async (ctx, _state, text) => {
    try {
      await clientList(ctx, 0, text.trim() || null);
    } catch (err) {
      await fail(ctx, err);
    }
  });

  c.callbackQuery(
    /^ad:otp:c:(\d+)$/,
    handle(async (ctx) => {
      const status = await s(ctx).clients.otpStatusForClient(actorOf(ctx), Number(ctx.match![1]));
      const { page, query } = await listPosition(ctx);
      await setState(ctx, { kind: 'otp_remove_client_confirm', clientId: status.client.id, page, query });
      await show(ctx, otpClientConfirmView(status));
    }),
  );

  c.callbackQuery(
    /^ad:otp:c:(\d+):ok$/,
    handle(async (ctx) => {
      const state = await expectState(ctx, 'otp_remove_client_confirm');
      if (state.clientId !== Number(ctx.match![1])) throw new DomainError('SESSION_EXPIRED');
      const client = await s(ctx).clients.removeOtpLimitForClient(actorOf(ctx), state.clientId);
      await setState(ctx, { kind: 'otp_remove_client_select', page: state.page, query: state.query });
      await show(ctx, otpClientDoneView(client));
    }),
  );
}

