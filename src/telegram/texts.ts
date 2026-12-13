import type { ErrorCode } from '../lib/errors.js';

export const esc = (s: string | number | null | undefined): string =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

let brandName = 'Blue SMS';

/** Brand shown in messages; set once at startup from BRAND_NAME. */
export function configureBrand(name: string): void {
  brandName = name.trim() || 'TempNumbers';
}
export const brand = (): string => brandName;

export const T = {
  linkPinned: '🔗 <b>Link Your Account Using The Button Below</b>',
  linkButton: '🔗 Link Account',

  get welcome() {
    return `👋 <b>Welcome to ${esc(brandName)}.</b>`;
  },
  get linkStart() {
    return `👋 <b>Welcome to ${esc(brandName)}.</b>\n\nLet's link your account.\n\nPlease enter your <b>username</b>:`;
  },
  askPassword: 'Please enter your <b>password</b>:\n\n<i>Your message will be deleted right away and the password is never stored.</i>',
  verifying: '⏳ Verifying your account...',
  linked: (account: string) =>
    `✅ <b>Account linked successfully!</b>\n\nAccount:\n<b>${esc(account)}</b>\n\nYou can now return to the group and use:\n\n/add`,
  linkFailed: '❌ <b>Unable to authenticate your account.</b>\n\nPlease check your username and password and try again.',
  linkExpired: '⌛ The linking session expired. Send /link to start again.',
  linkCancelled: 'Linking cancelled.',
  alreadyLinked: (account: string) => `🔗 This Telegram account is linked to <b>${esc(account)}</b>.\n\nTo switch accounts, link again below.`,
  openDmToLink: '🔗 Account linking happens in a private chat with me. Tap the button below.',

  notLinked: '❌ Your Telegram account is not linked.\n\nPlease click "🔗 Link Account" in the pinned message first.',

  checking: '⏳ Checking your account...',
  selectRange: (account: string, qty: number) => `👤 Account: <b>${esc(account)}</b>\n\nSelect a range\n(${qty} numbers each)`,
  noRanges: (account: string) => `👤 Account: <b>${esc(account)}</b>\n\n⚠️ No ranges are available right now. Please try again later.`,
  processing: '⏳ Processing your request...',
  menuExpired: '⌛ This menu has expired. Send /add again.',
  notYourMenu: '⛔ This menu belongs to someone else. Send /add to get your own.',
  menuDone: '✅ This request was already completed.',
  cancelled: 'Cancelled.',

  added: (account: string, range: string, got: number, wanted: number, delivered: boolean, dryRun: boolean) =>
    `${dryRun ? '🧪 <b>DRY RUN</b> — nothing was allocated on the panel\n\n' : ''}<b>${esc(account)}</b>\n\n✅ Numbers added:\n\n${esc(range)} (${got}/${wanted})\n\n` +
    (delivered ? '📄 Numbers sent to your DM as .txt' : "⚠️ I couldn't DM you the file. Open a chat with me, press <b>Start</b>, then send /mynumbers."),
  fileCaption: (range: string, count: number, dryRun: boolean) =>
    `${dryRun ? '🧪 <b>DRY RUN</b> — these numbers were NOT allocated to you\n\n' : ''}📄 <b>Your numbers are ready.</b>\n\nRange:\n<b>${esc(range)}</b>\n\nCount:\n<b>${count}</b>`,
  noBatch: "You haven't received any numbers yet. Use /add in the group.",

  get groupOnly() {
    return `📍 Please use /add in the ${esc(brandName)} group.`;
  },
  get help() {
    return (
      `<b>${esc(brandName)} Bot</b>\n\n` +
      `/link — link your ${esc(brandName)} account (private chat)\n` +
      '/account — show your linked account\n' +
      '/add — request numbers (in the group)\n' +
      '/mynumbers — get your latest numbers file again (private chat)\n' +
      '/unlink — unlink this Telegram account\n' +
      '/help — this message'
    );
  },

  account: (account: string, tgUsername: string | null, linkedAt: Date) =>
    `👤 <b>Your account</b>\n\n${esc(brandName)}: <b>${esc(account)}</b>\nTelegram: ${tgUsername ? '@' + esc(tgUsername) : '—'}\nLinked: ${linkedAt.toISOString().slice(0, 10)}\nStatus: 🟢 Active`,
  unlinked: '🔓 Your Telegram account has been unlinked.',
};

/** User-facing text for a domain error code. Never includes technical details. */
export function errorText(code: ErrorCode | 'UNEXPECTED', details?: Record<string, unknown>): string {
  switch (code) {
    case 'NOT_LINKED':
      return T.notLinked;
    case 'INVALID_CREDENTIALS':
    case 'NOT_A_CLIENT':
      return T.linkFailed;
    case 'CLIENT_INACTIVE':
      return `❌ Your ${esc(brandName)} account is not active. Please contact an admin.`;
    case 'LOGIN_THROTTLED':
      return `⏳ ${esc(brandName)} is limiting sign-in attempts. Please wait and try again.`;
    case 'PANEL_BUSY':
      return `⚠️ The panel is busy right now (shared API limit). This is not your personal cooldown — try again shortly.`;
    case 'RATE_LIMITED': {
      const ms = Number(details?.retryAfterMs ?? 60_000);
      const secs = Math.max(1, Math.ceil(ms / 1000));
      if (secs < 120) return `⏳ Too many attempts. Please try again in ${secs} second${secs === 1 ? '' : 's'}.`;
      const mins = Math.ceil(secs / 60);
      return `⏳ Too many attempts. Please try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
    }
    case 'BACKEND_UNAVAILABLE':
    case 'BACKEND_TIMEOUT':
      return `⚠️ ${esc(brandName)} auth/backend is not responding right now. Please try again in a few minutes.`;
    case 'RANGE_UNAVAILABLE':
      return '⚠️ That range is no longer available. Please choose another one.';
    case 'RANGE_EXHAUSTED':
      return '⚠️ Empty stock for that range — no free numbers left. Please choose another one.';
    case 'OTP_RESTRICTED':
      return '⚠️ You cannot request another batch yet.\n\nKindly generate more SMS with your available numbers';
    case 'USER_SUSPENDED':
      return '🚫 Your access has been suspended. Please contact an admin.';
    case 'BOT_DISABLED':
      return '⚠️ Number allocation is temporarily unavailable.\n\nPlease try again later.';
    case 'GROUP_NOT_ALLOWED':
      return '❌ This bot is not enabled in this group.';
    case 'DM_UNAVAILABLE':
      return "⚠️ I can't message you privately. Open a chat with me and press Start.";
    case 'INVALID_PAYOUT':
    case 'INVALID_NUMBER_LIMIT':
    case 'INVALID_INPUT':
      return `❌ ${esc(String(details?.message ?? 'Invalid value.'))}`;
    case 'PERMISSION_DENIED':
      return '⛔ You are not allowed to do that.';
    case 'DUPLICATE_REQUEST':
      return '⏳ Your previous request is still being processed.';
    case 'SESSION_EXPIRED':
      return '⌛ This session expired. Please start again.';
    case 'NOT_FOUND':
      return '❌ Not found.';
    case 'ALLOCATION_FAILED':
    case 'PAYOUT_MISCONFIGURED':
    case 'UNEXPECTED':
    default:
      return '⚠️ Something went wrong while processing your request. Please try again later or contact an admin.';
  }
}
