import { InlineKeyboard } from 'grammy';
import type { ClientProfile } from '../../domain/clients.js';
import type { Dashboard } from '../../domain/dashboard.js';
import type { OtpDecision } from '../../domain/otpGate.js';
import type { RangeView } from '../../domain/ranges.js';
import { formatPayout } from '../../domain/validation.js';
import type { AuditEntry, Page, TelegramAccount, TelegramAdmin, TelegramGroup } from '../../store/types.js';
import { addPager, cb, paginate } from '../keyboards.js';
import { brand, esc } from '../texts.js';

export interface View {
  text: string;
  kb: InlineKeyboard;
}

const back = (kb: InlineKeyboard, data = 'ad:home', label = '⬅️ Back') => kb.row().text(label, data);
const onOff = (on: boolean) => (on ? '🟢 ON' : '🔴 OFF');

export function dashboardView(d: Dashboard): View {
  const text =
    `📊 <b>${esc(brand())} Admin Panel</b>\n\n` +
    `Bot Status: ${onOff(d.botEnabled)}\n` +
    (d.mode === 'dry_run' ? `Mode: 🧪 <b>DRY RUN</b> (no real allocations)\n` : `Mode: ✅ LIVE\n`) +
    `\nOwner: ${d.ownerId === null ? 'not claimed yet' : `<code>${d.ownerId}</code>`}\nAdmins: ${d.admins}\nGroups: ${d.groups}\n\n` +
    `Linked Users: ${d.linkedUsers}\n\n` +
    `Numbers Per Add: ${d.numbersPerAdd}\n\n` +
    `Client Number Overrides: ${d.numberOverrides}\nClient OTP Overrides: ${d.otpOverrides}\n\n` +
    `OTP Gate: ${d.otpGate}\n\n` +
    `Default Payout: ${formatPayout(d.defaultPayout)}`;
  const kb = new InlineKeyboard()
    .text(`${d.botEnabled ? '🟢' : '🔴'} Bot Status`, 'ad:bot')
    .text('👥 Clients', 'ad:cl:0')
    .row()
    .text('📱 Ranges', 'ad:rg:0')
    .text('💰 Payout', 'ad:pay')
    .row()
    .text('🔢 Number Limit', 'ad:lim')
    .text('🔐 OTP Limit', 'ad:otp')
    .row()
    .text('👮 Admins', 'ad:adm')
    .text('💬 Groups', 'ad:grp')
    .row()
    .text('📜 Audit Log', 'ad:aud:0')
    .text('🔄 Refresh', 'ad:home');
  return { text, kb };
}

export function botStatusView(enabled: boolean): View {
  const kb = new InlineKeyboard().text(enabled ? '🔴 Turn OFF' : '🟢 Turn ON', enabled ? 'ad:bot:off' : 'ad:bot:on');
  return { text: `${enabled ? '🟢' : '🔴'} <b>Bot Status: ${enabled ? 'ON' : 'OFF'}</b>\n\nWhen OFF, users cannot request numbers. Linking and the admin panel keep working.`, kb: back(kb) };
}

// ─── Clients ───────────────────────────────────────────────────────────────

const linkIcon = (s: TelegramAccount['status']) => (s === 'active' ? '🟢' : s === 'suspended' ? '🚫' : '⚪');

export function clientsView(page: Page<TelegramAccount>, pageNo: number, perPage: number): View {
  const pages = Math.max(1, Math.ceil(page.total / perPage));
  const kb = new InlineKeyboard().text('🔎 Search Client', 'ad:cs').row();
  for (const a of page.items) kb.text(`${linkIcon(a.status)} ${a.clientUsername}${a.telegramUsername ? ` · @${a.telegramUsername}` : ''}`, cb('ad:c', a.telegramUserId)).row();
  addPager(kb, pageNo, pages, (p) => cb('ad:cl', p));
  return { text: `👥 <b>Clients</b> (${page.total} linked Telegram users)\n\nSelect a client or search.`, kb: back(kb) };
}

export function searchResultsView(query: string, results: TelegramAccount[]): View {
  const kb = new InlineKeyboard();
  for (const a of results) kb.text(`${linkIcon(a.status)} ${a.clientUsername}${a.telegramUsername ? ` · @${a.telegramUsername}` : ''}`, cb('ad:c', a.telegramUserId)).row();
  kb.text('🔎 Search again', 'ad:cs');
  return {
    text: results.length ? `🔎 Results for <b>${esc(query)}</b>:` : `🔎 No linked client matches <b>${esc(query)}</b>.`,
    kb: back(kb, 'ad:cl:0'),
  };
}

export function otpStatusLine(otp: OtpDecision | null): string {
  if (!otp) return '⚠️ Unknown (panel unreachable)';
  switch (otp.reason) {
    case 'gate_disabled':
      return '🟢 Allowed (gate disabled)';
    case 'override_always':
      return '🟢 Allowed (permanent override)';
    case 'override_once':
      return '🟢 Allowed (one-time override pending)';
    case 'unlock_all':
      return '🟢 Allowed (unlocked for all clients)';
    case 'released':
      return '🟢 Allowed (previous batch taken back on the panel)';
    case 'no_previous':
      return '🟢 Allowed (no previous batch)';
    case 'met':
      return `🟢 Allowed (${otp.count}/${otp.gate} SMS)`;
    case 'restricted':
      return `🔴 Restricted (${otp.count}/${otp.gate} SMS)`;
  }
}

export function clientProfileView(p: ClientProfile): View {
  const a = p.account;
  const tg = a.telegramUserId;
  const override = p.override?.otpOverride ?? 'none';
  const text =
    `👤 <b>${esc(a.clientUsername)}</b>\n\n` +
    `Telegram:\n${a.telegramUsername ? '@' + esc(a.telegramUsername) : '—'} (<code>${tg}</code>)\n\n` +
    `Website Account:\n${esc(a.clientUsername)} (ID <code>${a.clientId}</code>)\n\n` +
    `Link:\n${linkIcon(a.status)} ${a.status[0]!.toUpperCase()}${a.status.slice(1)}\n\n` +
    `OTP:\n${otpStatusLine(p.otp)}${override !== 'none' ? `\nOverride: ${override === 'always' ? '♾ Permanent' : '1️⃣ One-time'}` : ''}\n\n` +
    `Number Limit:\n${p.effectiveNumberLimit}${p.override?.numberLimit ? ` (custom, default ${p.defaultNumberLimit})` : ' (default)'}\n\n` +
    `Allocations:\n${p.allocations}` +
    (p.lastAllocation
      ? `\n\nLast batch:\n${esc(p.lastAllocation.rangeName ?? '—')} · ${p.lastAllocation.allocated} numbers · ${p.lastAllocation.completedAt?.toISOString().slice(0, 16).replace('T', ' ')} UTC`
      : '');
  const kb = new InlineKeyboard()
    .text('🔐 OTP Override', cb('ad:c', tg, 'otp'))
    .text('🔢 Number Limit', cb('ad:c', tg, 'lim'))
    .row()
    .text('🔄 Re-check OTP (panel)', cb('ad:c', tg, 'chk'))
    .row();
  if (a.status === 'active') kb.text('🔗 Unlink Account', cb('ad:c', tg, 'unl'));
  kb.text(a.status === 'suspended' ? '✅ Unsuspend' : '🚫 Suspend', cb('ad:c', tg, a.status === 'suspended' ? 'uns' : 'sus'));
  return { text, kb: back(kb, 'ad:cl:0') };
}

export function otpOverrideView(p: ClientProfile): View {
  const tg = p.account.telegramUserId;
  const current = p.override?.otpOverride ?? 'none';
  const kb = new InlineKeyboard()
    .text(`${current === 'once' ? '✅ ' : ''}1️⃣ Allow next batch (one-time)`, cb('ad:c', tg, 'otp', 'once'))
    .row()
    .text(`${current === 'always' ? '✅ ' : ''}♾ Remove OTP limit (permanent)`, cb('ad:c', tg, 'otp', 'always'))
    .row()
    .text(`${current === 'none' ? '✅ ' : ''}🔒 Enforce OTP limit`, cb('ad:c', tg, 'otp', 'none'));
  return {
    text: `🔐 <b>OTP override — ${esc(p.account.clientUsername)}</b>\n\nOTP status:\n${otpStatusLine(p.otp)}\n\n<i>One-time</i> lets the client take one more batch, then the gate applies again.\n<i>Permanent</i> exempts the client until you enforce the limit again.`,
    kb: back(kb, cb('ad:c', tg)),
  };
}

export function clientLimitView(p: ClientProfile): View {
  const tg = p.account.telegramUserId;
  const kb = new InlineKeyboard().text('✏️ Set custom limit', cb('ad:c', tg, 'lim', 'set'));
  if (p.override?.numberLimit) kb.row().text('↩️ Use default', cb('ad:c', tg, 'lim', 'reset'));
  return {
    text: `🔢 <b>Number limit — ${esc(p.account.clientUsername)}</b>\n\nDefault:\n${p.defaultNumberLimit}\n\nCustom:\n${p.override?.numberLimit ?? '—'}`,
    kb: back(kb, cb('ad:c', tg)),
  };
}

export function confirmView(text: string, yes: string, no: string): View {
  return { text, kb: new InlineKeyboard().text('✅ Confirm', yes).text('❌ Cancel', no) };
}

// ─── Ranges ────────────────────────────────────────────────────────────────

export const RANGES_PER_PAGE = 10;

/**
 * Checklist of the panel's ranges: tap a range to show/hide it for clients in /add,
 * ⚙️ opens its details (payout, stock).
 */
export function rangesView(ranges: RangeView[], page: number): View {
  const slice = paginate(ranges, page, RANGES_PER_PAGE);
  const kb = new InlineKeyboard();
  for (const r of slice.items) {
    kb.text(`${r.enabled ? '✅' : '⬜'} ${r.name} (${r.available})`, cb('ad:rt', r.id, slice.page))
      .text('⚙️', cb('ad:r', r.id))
      .row();
  }
  addPager(kb, slice.page, slice.pages, (p) => cb('ad:rg', p));
  kb.row().text('✅ Show all', cb('ad:rall', 'on', slice.page)).text('⬜ Hide all', cb('ad:rall', 'off', slice.page));
  kb.row().text('🔄 Refresh', cb('ad:rgr', slice.page));
  const shown = ranges.filter((r) => r.enabled).length;
  return {
    text:
      `📱 <b>Ranges</b>\nPage ${slice.page + 1} / ${slice.pages}\n\n` +
      `Tick the ranges your clients can pick in /add.\n✅ shown · ⬜ hidden · free numbers in brackets\n⚙️ opens payout and details.\n\n` +
      `Shown to clients: <b>${shown}</b> of ${ranges.length}\n` +
      `<i>Ranges with 0 free numbers are left out of /add automatically.</i>`,
    kb: back(kb),
  };
}

export function hideAllRangesConfirmView(page: number): View {
  return confirmView(
    '⬜ <b>Hide all ranges from clients?</b>\n\n/add will show no ranges until you tick some again.',
    cb('ad:rall', 'off!', page),
    cb('ad:rg', page),
  );
}

export function rangeView(r: RangeView): View {
  const text =
    `📱 <b>Range</b>\n<code>${esc(r.name)}</code>\n\n` +
    `Available:\n${r.available}\n\n` +
    `Payout:\n${formatPayout(r.effectivePayout)} (${r.payoutSource === 'custom' ? 'this range' : r.payoutSource === 'rule' ? 'payout rule' : 'default'})\n\n` +
    `Your payout (agent):\n${r.agentPayout === null ? '—' : formatPayout(r.agentPayout)}\n\n` +
    `Status:\n${r.enabled ? '🟢 Active' : '🔴 Disabled'}`;
  const kb = new InlineKeyboard().text('💰 Change Payout', cb('ad:r', r.id, 'pay'));
  if (r.customPayout !== null) kb.text('↩️ Default Payout', cb('ad:r', r.id, 'payr'));
  kb.row()
    .text('📊 View Stock', cb('ad:r', r.id))
    .text(r.enabled ? '🔴 Disable' : '🟢 Enable', cb('ad:r', r.id, r.enabled ? 'off' : 'on'));
  return { text, kb: back(kb, 'ad:rg:0') };
}

// ─── Settings ──────────────────────────────────────────────────────────────

export function settingView(title: string, current: string, help: string, changeData: string): View {
  return {
    text: `${title}\n\nCurrent:\n<b>${current}</b>\n\n${help}`,
    kb: back(new InlineKeyboard().text('✏️ Change', changeData)),
  };
}

export const cancelKb = () => new InlineKeyboard().text('❌ Cancel', 'ad:x');

// ─── Admins / groups / audit ──────────────────────────────────────────────

export function adminsView(admins: TelegramAdmin[], viewerIsOwner: boolean): View {
  const lines = admins.map((a) => `${a.role === 'owner' ? '👑' : '👮'} ${a.username ? '@' + esc(a.username) : ''} <code>${a.telegramUserId}</code>`);
  const kb = new InlineKeyboard();
  if (viewerIsOwner) {
    kb.text('➕ Add Admin', 'ad:adm:add').row();
    for (const a of admins.filter((x) => x.role !== 'owner')) kb.text(`➖ Remove ${a.username ? '@' + a.username : a.telegramUserId}`, cb('ad:adm:rm', a.telegramUserId)).row();
  }
  return {
    text: `👮 <b>Admins</b>\n\nCurrent Admins: ${admins.length}\n\n${lines.join('\n')}${viewerIsOwner ? '' : '\n\n<i>Only the owner can add or remove admins.</i>'}`,
    kb: back(kb),
  };
}

export function groupsView(groups: TelegramGroup[]): View {
  const kb = new InlineKeyboard();
  for (const g of groups) kb.text(`${g.enabled ? '🟢' : '🔴'} ${g.title}`, cb('ad:g', g.chatId)).row();
  return {
    text:
      `💬 <b>Groups</b>\n\n${groups.length ? groups.map((g) => `${g.enabled ? '🟢' : '🔴'} ${esc(g.title)}\n<code>${g.chatId}</code>`).join('\n\n') : 'No groups approved yet.'}\n\n` +
      `To approve a group, add the bot to it and send /approvegroup there.\nTo post the pinned link message, send /linkmessage in the group.`,
    kb: back(kb),
  };
}

export function groupView(g: TelegramGroup): View {
  const kb = new InlineKeyboard()
    .text(g.enabled ? '🔴 Disable' : '🟢 Enable', cb('ad:g', g.chatId, g.enabled ? 'off' : 'on'))
    .text('🗑 Remove', cb('ad:g', g.chatId, 'rm'));
  return { text: `💬 <b>${esc(g.title)}</b>\n\nChat ID:\n<code>${g.chatId}</code>\n\nStatus:\n${g.enabled ? '🟢 Active' : '🔴 Disabled'}`, kb: back(kb, 'ad:grp') };
}

const fmtVal = (v: unknown) => (v === null || v === undefined ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));

export function auditView(page: Page<AuditEntry>, pageNo: number, perPage: number): View {
  const pages = Math.max(1, Math.ceil(page.total / perPage));
  const body = page.items
    .map(
      (e) =>
        `<b>${esc(e.action)}</b> · ${e.createdAt.toISOString().slice(0, 19).replace('T', ' ')}\n` +
        `by ${esc(e.actorName ?? 'system')}${e.target ? ` · ${esc(e.target)}` : ''}\n` +
        (e.before !== null || e.after !== null ? `${esc(fmtVal(e.before)).slice(0, 120)} → ${esc(fmtVal(e.after)).slice(0, 200)}` : ''),
    )
    .join('\n\n');
  const kb = addPager(new InlineKeyboard(), pageNo, pages, (p) => cb('ad:aud', p));
  return { text: `📜 <b>Audit Log</b> (${page.total})\n\n${body || 'Nothing yet.'}`, kb: back(kb) };
}
