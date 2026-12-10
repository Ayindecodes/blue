import { InlineKeyboard } from 'grammy';
import type { ClientOtpStatus } from '../../domain/clients.js';
import type { OtpDecision } from '../../domain/otpGate.js';
import type { RangeView } from '../../domain/ranges.js';
import { formatPayout } from '../../domain/validation.js';
import type { PanelClient } from '../../panel/types.js';
import type { PayoutRule } from '../../store/types.js';
import { addPager, cb, paginate } from '../keyboards.js';
import { esc } from '../texts.js';
import type { View } from './views.js';

export const PAYOUT_RANGES_PER_PAGE = 10;
export const OTP_CLIENTS_PER_PAGE = 10;

const utc = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

export const INVALID_PAYOUT_TEXT = '❌ <b>Invalid payout.</b>\n\nPlease enter a valid amount such as:\n0.007';
export const INVALID_OTP_LIMIT_TEXT = '❌ <b>Invalid OTP limit.</b>\n\nPlease enter a positive whole number such as:\n20';

// ─── 💰 Payout ──────────────────────────────────────────────────────────────

const ruleLine = (r: PayoutRule) => `your ${formatPayout(r.agentPayout)} → client ${formatPayout(r.clientPayout)}`;

export function payoutMenuView(defaultPayout: number, customRanges: number, rules: PayoutRule[] = []): View {
  const text =
    `💰 <b>PAYOUT</b>\n\nDefault payout: <b>${formatPayout(defaultPayout)}</b>\n\n` +
    `Set one amount for every uploaded range\nor choose a specific range.` +
    (rules.length ? `\n\n📐 Payout rules:\n${rules.map((r) => `• ${ruleLine(r)}`).join('\n')}` : '') +
    (customRanges > 0 ? `\n\n<i>${customRanges} range${customRanges === 1 ? ' has' : 's have'} their own payout.</i>` : '');
  const kb = new InlineKeyboard()
    .text('🌐 Set payout for all', 'ad:pay:all')
    .row()
    .text('📋 Set payout for a range', 'ad:pay:rg:0')
    .row()
    .text('📐 Payout rules', 'ad:pay:rules')
    .row()
    .text('« Back', 'ad:home');
  return { text, kb };
}

/** Rules list with how many ranges each rule currently sets the payout for. */
export function payoutRulesView(rules: PayoutRule[], coverage: Map<number, number>): View {
  const covered = (r: PayoutRule) => coverage.get(r.agentPayout) ?? 0;
  const body = rules.length
    ? rules.map((r) => `• ${ruleLine(r)}  <i>(${covered(r)} range${covered(r) === 1 ? '' : 's'})</i>`).join('\n')
    : '<i>No rules yet.</i>';
  const kb = new InlineKeyboard();
  for (const r of rules) kb.text(`🗑 Remove ${ruleLine(r)}`, cb('ad:pay:rule:rm', formatPayout(r.agentPayout))).row();
  kb.text('➕ Add rule', 'ad:pay:rule:add').row().text('« Back', 'ad:pay');
  return {
    text:
      `📐 <b>PAYOUT RULES</b>\n\nSet the client payout by what <b>you</b> are paid for a range.\n\n${body}\n\n` +
      `<i>Order: a range's own payout → rule → default payout. Rules also cover ranges you add later.</i>`,
    kb,
  };
}

export function payoutRulePromptView(): View {
  return {
    text: `➕ <b>Add payout rule</b>\n\nSend <b>your payout</b> and the <b>client payout</b>, separated by a space.\n\nExample:\n0.022 0.01`,
    kb: new InlineKeyboard().text('❌ Cancel', 'ad:pay:rules'),
  };
}

export const INVALID_RULE_TEXT = '❌ <b>Invalid rule.</b>\n\nSend your payout and the client payout, for example:\n0.022 0.01';

export function payoutAllPromptView(defaultPayout: number, customRanges: number, rules = 0): View {
  return {
    text:
      `Set payout for all uploaded ranges.\n\nCurrent default payout: <b>${formatPayout(defaultPayout)}</b>\n\n` +
      `Send the new payout amount.\nExample: 0.007` +
      (customRanges > 0 ? `\n\n<i>${customRanges} range${customRanges === 1 ? '' : 's'} with their own payout will also be set to this amount.</i>` : '') +
      (rules > 0 ? `\n\n<i>Ranges covered by your ${rules} payout rule${rules === 1 ? '' : 's'} keep their rule.</i>` : ''),
    kb: new InlineKeyboard().text('❌ Cancel', 'ad:pay'),
  };
}

export function payoutAllDoneView(payout: number, cleared: string[]): View {
  return {
    text:
      `✅ <b>Default payout updated successfully.</b>\n\nNew payout: <b>${formatPayout(payout)}</b>` +
      (cleared.length ? `\n\nAlso applied to ${cleared.length} range${cleared.length === 1 ? '' : 's'} that had their own payout.` : ''),
    kb: new InlineKeyboard().text('« Back', 'ad:pay'),
  };
}

export function payoutRangeSelectView(ranges: RangeView[], page: number): View {
  const slice = paginate(ranges, page, PAYOUT_RANGES_PER_PAGE);
  const kb = new InlineKeyboard();
  for (const r of slice.items) kb.text(r.name, cb('ad:pay:r', r.id)).row();
  addPager(kb, slice.page, slice.pages, (p) => cb('ad:pay:rg', p));
  kb.row().text('« Back', 'ad:pay');
  return {
    text: ranges.length ? 'Select a range to change its payout:' : 'No ranges are uploaded on the panel.',
    kb,
  };
}

export function payoutRangePromptView(r: RangeView, from: 'payout' | 'ranges'): View {
  return {
    text:
      `Selected range:\n\n<code>${esc(r.name)}</code>\n\nCurrent payout: <b>${formatPayout(r.effectivePayout)}</b>` +
      `${r.customPayout === null ? ' (default)' : ''}\n\nSend the new payout amount.\nExample: 0.007`,
    kb: new InlineKeyboard().text('❌ Cancel', from === 'ranges' ? cb('ad:r', r.id) : 'ad:pay:rg:0'),
  };
}

export function payoutRangeDoneView(r: RangeView, payout: number, from: 'payout' | 'ranges'): View {
  const kb =
    from === 'ranges'
      ? new InlineKeyboard().text('« Back', cb('ad:r', r.id))
      : new InlineKeyboard().text('📋 Another range', 'ad:pay:rg:0').row().text('« Back', 'ad:pay');
  return {
    text: `✅ <b>Range payout updated.</b>\n\nRange:\n<code>${esc(r.name)}</code>\n\nNew payout:\n<b>${formatPayout(payout)}</b>`,
    kb,
  };
}

// ─── 🔐 OTP Limit ───────────────────────────────────────────────────────────

export function otpMenuView(gate: number, unlockAllAt: string | null): View {
  const text =
    `🔐 <b>OTP LIMIT</b>\n\nCurrent OTP limit: <b>${gate}</b>\n\n` +
    `Set the gate or unlock the next add for\nall/one client.` +
    (unlockAllAt ? `\n\n<i>Last unlocked for all: ${utc(unlockAllAt)}</i>` : '');
  const kb = new InlineKeyboard()
    .text('⚙️ Set OTP Limit', 'ad:otp:set')
    .row()
    .text('🌐 Remove OTP Limit for all', 'ad:otp:all')
    .row()
    .text('👤 Remove OTP Limit for a client', 'ad:otp:cl:0')
    .row()
    .text('« Back', 'ad:home');
  return { text, kb };
}

export function otpLimitPromptView(gate: number): View {
  return {
    text: `Current OTP limit: <b>${gate}</b>\n\nSend the new OTP limit.\n\nExample:\n20`,
    kb: new InlineKeyboard().text('❌ Cancel', 'ad:otp'),
  };
}

export function otpLimitDoneView(gate: number): View {
  return {
    text: `✅ <b>OTP limit updated.</b>\n\nNew OTP limit: <b>${gate}</b>`,
    kb: new InlineKeyboard().text('« Back', 'ad:otp'),
  };
}

export function otpRemoveAllConfirmView(): View {
  return {
    text:
      `⚠️ <b>Remove the OTP limit for ALL clients?</b>\n\n` +
      `This will allow all clients to request their next\nbatch without the normal OTP gate.\n\nAre you sure?`,
    kb: new InlineKeyboard().text('✅ Confirm', 'ad:otp:all:ok').text('❌ Cancel', 'ad:otp'),
  };
}

export function otpRemoveAllDoneView(gate: number): View {
  return {
    text:
      `✅ <b>OTP limit removed for all clients.</b>\n\n` +
      `Every client can request their next batch without the OTP gate. After that batch, the normal limit (${gate}) applies again.`,
    kb: new InlineKeyboard().text('« Back', 'ad:otp'),
  };
}

export function otpClientSelectView(clients: PanelClient[], page: number, query: string | null): View {
  const slice = paginate(clients, page, OTP_CLIENTS_PER_PAGE);
  const kb = new InlineKeyboard();
  for (const c of slice.items) kb.text(`👤 ${c.username}`, cb('ad:otp:c', c.id)).row();
  addPager(kb, slice.page, slice.pages, (p) => cb('ad:otp:cl', p));
  if (query) kb.row().text('✖️ Clear search', 'ad:otp:cl:0:x');
  kb.row().text('« Back', 'ad:otp');
  const head = query
    ? clients.length
      ? `Clients matching <b>${esc(query)}</b>:`
      : `No client matches <b>${esc(query)}</b>.`
    : 'Select a client to remove the OTP limit:';
  return { text: `${head}\n\n<i>Or send a username or client ID to search.</i>`, kb };
}

export function otpClientStatusLine(otp: OtpDecision | null, override: string): string {
  if (override === 'always') return '🔓 Not limited (permanent override)';
  if (!otp) return '⚠️ Unknown (panel unreachable)';
  switch (otp.reason) {
    case 'restricted':
      return `🔒 Limited (${otp.count}/${otp.gate} SMS)`;
    case 'met':
      return `🔓 Not limited (${otp.count}/${otp.gate} SMS reached)`;
    case 'override_once':
      return '🔓 Next add already unlocked';
    case 'unlock_all':
      return '🔓 Next add unlocked (for all clients)';
    case 'released':
      return '🔓 Not limited (previous batch taken back on the panel)';
    case 'no_previous':
      return '🔓 Not limited (no previous batch)';
    case 'override_always':
      return '🔓 Not limited (permanent override)';
    case 'gate_disabled':
      return '🔓 Not limited (gate disabled)';
  }
}

export function otpClientConfirmView(st: ClientOtpStatus): View {
  return {
    text:
      `Client:\n<b>${esc(st.client.username)}</b>\n\nCurrent OTP status:\n${otpClientStatusLine(st.otp, st.override)}\n\n` +
      `Remove the OTP limit for this client?`,
    kb: new InlineKeyboard().text('✅ Confirm', cb('ad:otp:c', st.client.id, 'ok')).text('❌ Cancel', 'ad:otp:cl:back'),
  };
}

export function otpClientDoneView(client: PanelClient): View {
  return {
    text:
      `✅ <b>OTP limit removed for ${esc(client.username)}.</b>\n\n` +
      `The client can now request the next add without\nthe normal OTP gate.`,
    kb: new InlineKeyboard().text('👤 Another client', 'ad:otp:cl:back').row().text('« Back', 'ad:otp'),
  };
}
