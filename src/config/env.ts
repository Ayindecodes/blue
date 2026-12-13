import 'dotenv/config';
import { z } from 'zod';

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

/** Shared settings used by the main bot and the OTP forwarder process. */
const SharedEnvSchema = z.object({
  OWNER_TELEGRAM_ID: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().positive().optional()),
  OWNER_CLAIM_CODE: optionalString,
  BRAND_NAME: z.string().trim().min(1).max(40).default('Blue SMS'),
  INSTANCE_ID: optionalString,

  DATABASE_URL: z.string().min(1),
  REDIS_URL: optionalString,

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  OTP_BOT_TOKEN: optionalString,
  OTP_FOOTER: optionalString,
  OTP_SEND_INTERVAL_MS: z.coerce.number().int().min(500).max(60_000).default(3100),
  OTP_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  OTP_HTTP_PORT: z.coerce.number().int().positive().default(8081),
  /**
   * Poll Agent API CDR when webhook cannot reach this host.
   * Default false: number-adder runs without OTP; enable only with OTP_BOT_TOKEN.
   */
  OTP_POLL_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === '1' || (typeof v === 'string' && v.toLowerCase() === 'true')),
  OTP_POLL_SECONDS: z.coerce.number().int().min(5).max(300).default(20),
});

const MainEnvSchema = SharedEnvSchema.extend({
  /** Prefer TELEGRAM_BOT_TOKEN; loadEnv also accepts BOT_TOKEN as an alias. */
  TELEGRAM_BOT_TOKEN: z.string().min(10, 'TELEGRAM_BOT_TOKEN (or BOT_TOKEN) is required'),
  TELEGRAM_ADMIN_BOT_TOKEN: optionalString,

  /**
   * Approved working group. Positive IDs like 5587633825 are normalised to
   * Telegram supergroup form `-1005587633825`. Negative IDs are kept as-is.
   * Owner can still `/approvegroup` in-chat to confirm the live chat id.
   */
  TELEGRAM_GROUP_ID: optionalString,
  TELEGRAM_GROUP_TITLE: optionalString,

  /** Public site origin (SPA), e.g. https://blue-sms.net */
  TEMP_NUMBERS_BASE_URL: z.string().url().default('https://blue-sms.net'),
  /** Web REST API host, e.g. https://api.blue-sms.net */
  BLUE_SMS_API_BASE_URL: z.string().url().default('https://api.blue-sms.net'),
  /** Agent Developer API host, e.g. https://agent-api.blue-sms.net */
  BLUE_SMS_AGENT_API_BASE_URL: z.string().url().default('https://agent-api.blue-sms.net'),

  TEMP_NUMBERS_AGENT_USERNAME: z.string().min(1),
  TEMP_NUMBERS_AGENT_PASSWORD: z.string().min(1),
  /**
   * Agent Developer API Bearer key (preferred for allocate).
   * When empty, the bot falls back to the web API with the agent username/password.
   */
  TEMP_NUMBERS_API_TOKEN: optionalString,

  /**
   * Payment term string sent to POST /v1/allocations (e.g. "7/1", "1/1", "30/30").
   * Legacy numeric TEMP_NUMBERS_PAYTERM values from intSwitch bots are mapped when possible.
   */
  TEMP_NUMBERS_PAYTERM: z
    .string()
    .trim()
    .default('7/1')
    .transform((v) => mapPayterm(v)),

  TEMP_NUMBERS_AGENT_ID: z.coerce.number().int().positive().optional(),
  PANEL_UTC_OFFSET_MINUTES: z.coerce.number().int().min(-720).max(840).default(0),

  ALLOCATION_MODE: z.enum(['live', 'dry_run']).default('dry_run'),

  HTTP_PORT: z.coerce.number().int().positive().default(8080),
  SMS_WEBHOOK_SECRET: optionalString,

  DEFAULT_NUMBERS_PER_ADD: z.coerce.number().int().min(1).max(500).default(40),
  /** Re-add OTP gate threshold; 0 disables the gate (Mediatel-style forwarder is separate). */
  DEFAULT_OTP_GATE: z.coerce.number().int().min(0).max(10_000).default(0),
  DEFAULT_PAYOUT: z.coerce.number().positive().default(0.008),

  /** Per-Telegram-user /add rate limit. */
  USER_ADD_RATE_LIMIT: z.coerce.number().int().min(1).max(100).default(5),
  USER_ADD_RATE_WINDOW_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
});

const OtpEnvSchema = SharedEnvSchema.extend({
  OTP_BOT_TOKEN: z.string().min(10, 'OTP_BOT_TOKEN is required for the OTP forwarder'),
  TEMP_NUMBERS_BASE_URL: z.string().url().default('https://blue-sms.net'),
  BLUE_SMS_API_BASE_URL: z.string().url().default('https://api.blue-sms.net'),
  BLUE_SMS_AGENT_API_BASE_URL: z.string().url().default('https://agent-api.blue-sms.net'),
  TEMP_NUMBERS_AGENT_USERNAME: optionalString,
  TEMP_NUMBERS_AGENT_PASSWORD: optionalString,
  TEMP_NUMBERS_API_TOKEN: optionalString,
});

const ownerRefine = {
  message: 'Set OWNER_TELEGRAM_ID or OWNER_CLAIM_CODE',
  path: ['OWNER_TELEGRAM_ID'] as (string | number)[],
};

const MainEnvWithOwner = MainEnvSchema.refine(
  (e) => e.OWNER_TELEGRAM_ID !== undefined || e.OWNER_CLAIM_CODE !== undefined,
  ownerRefine,
);

const OtpEnvWithOwner = OtpEnvSchema.refine(
  (e) => e.OWNER_TELEGRAM_ID !== undefined || e.OWNER_CLAIM_CODE !== undefined,
  ownerRefine,
);

export type Env = z.infer<typeof MainEnvSchema>;
export type OtpEnv = z.infer<typeof OtpEnvSchema>;

function parseOrThrow<T>(schema: z.ZodType<T>, source: NodeJS.ProcessEnv): T {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}

/** Map legacy intSwitch numeric payterms onto Blue SMS strings when someone pastes an old .env. */
function mapPayterm(raw: string): string {
  const legacy: Record<string, string> = {
    '1': '1/1',
    '2': '7/1',
    '3': '7/7',
    '6': '15/15',
    '7': '30/30',
    '8': '30/45',
  };
  if (legacy[raw]) return legacy[raw]!;
  if (/^\d+\/\d+$/.test(raw)) return raw;
  return raw;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const normalised: NodeJS.ProcessEnv = { ...source };
  if (!normalised.TELEGRAM_BOT_TOKEN?.trim() && normalised.BOT_TOKEN?.trim()) {
    normalised.TELEGRAM_BOT_TOKEN = normalised.BOT_TOKEN;
  }
  return parseOrThrow(MainEnvWithOwner, normalised);
}

export function loadOtpEnv(source: NodeJS.ProcessEnv = process.env): OtpEnv {
  return parseOrThrow(OtpEnvWithOwner, source);
}

export function otpFooter(env: { OTP_FOOTER?: string; BRAND_NAME: string }): string {
  return env.OTP_FOOTER?.trim() || `Panel - ${env.BRAND_NAME}`;
}

/**
 * Telegram group/supergroup chat ids are negative.
 * Users often paste the positive absolute id from bots/clients; map that to `-100{id}`.
 */
export function normaliseTelegramGroupId(raw: string | number): number {
  const text = String(raw).trim();
  const n = Number(text);
  if (!Number.isFinite(n) || n === 0) {
    throw new Error(`Invalid TELEGRAM_GROUP_ID: ${text}`);
  }
  const truncated = Math.trunc(n);
  if (truncated < 0) return truncated;
  return Number(`-100${truncated}`);
}
