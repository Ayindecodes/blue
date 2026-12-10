/**
 * Render an incoming SMS as a Telegram HTML message (Mediatel-shaped layout).
 * Bodies are escaped; numbers are masked; OTP codes are extracted for tap-to-copy.
 */

const LINE = '━━━━━━━━━━━━━━━━━━';
const MAX_BODY = 3000;

const KEYWORD_CODE =
  /(?:code|otp|pin|passcode|verification|kode|codigo|código|код)\D{0,20}?(?<!\d)(\d{3}[- ]\d{3}|\d{4,8})(?!\d)/i;
const ANY_CODE = /(?<![\d+])(\d{3}[- ]\d{3}|\d{4,8})(?!\d)/;

const SENDER_ICONS: Record<string, string> = {
  whatsapp: '🟢',
  telegram: '✈️',
  facebook: '📘',
  instagram: '📸',
  google: '🔎',
  tiktok: '🎵',
  apple: '🍏',
  microsoft: '🪟',
  twitter: '🐦',
  snapchat: '👻',
};

export interface SmsRenderInput {
  number: string;
  sender: string;
  body: string;
  receivedAt: Date;
  /** Range name from the panel when known (e.g. "Nigeria-Smile-KM-10"). */
  rangeName?: string | null;
}

export function esc(s: string | number | null | undefined): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function extractOtp(body: string): string | null {
  const match = KEYWORD_CODE.exec(body) ?? ANY_CODE.exec(body);
  return match?.[1] ?? null;
}

/** '+2347012316670' → '23470****16670' */
export function maskNumber(number: string): string {
  const digits = number.replace(/\D/g, '');
  if (digits.length > 10) return `${digits.slice(0, 5)}****${digits.slice(-5)}`;
  if (digits.length > 6) return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
  return digits;
}

export function senderIcon(sender: string): string {
  const lowered = sender.toLowerCase();
  for (const [name, icon] of Object.entries(SENDER_ICONS)) {
    if (lowered.includes(name)) return icon;
  }
  return '❓';
}

/** Best-effort country from a Blue SMS range name (`Nigeria|Glo|SH-01` or `Nigeria-Smile-…`). */
export function countryFromRange(rangeName: string | null | undefined): { country: string; flag: string } {
  if (!rangeName) return { country: 'Unknown', flag: '' };
  const raw = (rangeName.includes('|') ? rangeName.split('|')[0] : rangeName.split('-')[0])?.trim() || '';
  const country = raw ? raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase() : 'Unknown';
  return { country, flag: countryFlag(raw) };
}

function countryFlag(countryRaw: string): string {
  const key = countryRaw.trim().toLowerCase();
  const map: Record<string, string> = {
    nigeria: '🇳🇬',
    venezuela: '🇻🇪',
    ghana: '🇬🇭',
    kenya: '🇰🇪',
    india: '🇮🇳',
    usa: '🇺🇸',
    uk: '🇬🇧',
    britain: '🇬🇧',
  };
  return map[key] ?? '';
}

export function formatTimestamp(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}`;
}

export function renderSms(msg: SmsRenderInput, footer: string): string {
  const { country, flag } = countryFromRange(msg.rangeName);
  const otp = extractOtp(msg.body);
  const body = msg.body.length <= MAX_BODY ? msg.body : `${msg.body.slice(0, MAX_BODY)}…`;
  const flagBit = flag ? ` ${flag}` : '';
  const lines = [
    `📨 <b>New SMS Received</b>${flagBit}`,
    LINE,
    `🌍 <b>Country:</b>${flagBit} ${esc(country)}`,
    `📱 <b>Number:</b> ${esc(maskNumber(msg.number))}`,
    `📌 <b>Sender:</b> ${senderIcon(msg.sender)} ${esc(msg.sender)}`,
    `📅 <b>Date/Time:</b> ${esc(formatTimestamp(msg.receivedAt))} UTC`,
  ];
  if (otp) lines.push(`🔑 <b>OTP:</b> <code>${esc(otp)}</code>`);
  lines.push(LINE, '💬 <b>Message:</b>', `<blockquote>${esc(body)}</blockquote>`);
  if (footer) lines.push(LINE, `<i>${esc(footer)}</i>`);
  return lines.join('\n');
}
