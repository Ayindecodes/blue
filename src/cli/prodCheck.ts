/**
 * Lightweight production readiness printout (no secrets).
 * Prefer `npx tsx src/cli/checkInstance.ts` with a filled env.
 *
 * Number-adder can run without OTP / webhook / Agent API Bearer
 * (web allocate fallback). Those are reported as optional.
 */
import 'dotenv/config';

const requiredForNumberAdder = [
  'TELEGRAM_BOT_TOKEN',
  'TEMP_NUMBERS_AGENT_USERNAME',
  'TEMP_NUMBERS_AGENT_PASSWORD',
  'DATABASE_URL',
];

const optionalPreferred = [
  'TEMP_NUMBERS_API_TOKEN',
  'TELEGRAM_GROUP_ID',
  'REDIS_URL',
  'TELEGRAM_ADMIN_BOT_TOKEN',
  'TEMP_NUMBERS_AGENT_ID',
];

const otpDeferred = ['OTP_BOT_TOKEN', 'SMS_WEBHOOK_SECRET', 'OTP_POLL_ENABLED'];

const hasBotToken = Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim() || process.env.BOT_TOKEN?.trim());
const missingRequired = requiredForNumberAdder.filter((k) => {
  if (k === 'TELEGRAM_BOT_TOKEN') return !hasBotToken;
  return !process.env[k]?.trim();
});

const ownerOk = Boolean(process.env.OWNER_TELEGRAM_ID?.trim() || process.env.OWNER_CLAIM_CODE?.trim());
const readyForNumberAdder = missingRequired.length === 0 && ownerOk;

console.log(
  JSON.stringify(
    {
      brand: process.env.BRAND_NAME ?? 'Blue SMS',
      mode: process.env.ALLOCATION_MODE ?? 'dry_run',
      priority: 'number-adder',
      missingRequiredForNumberAdder: missingRequired,
      ownerConfigured: ownerOk,
      presentPreferred: optionalPreferred.filter((k) => Boolean(process.env[k]?.trim())),
      otpDeferredPresent: otpDeferred.filter((k) => Boolean(process.env[k]?.trim())),
      agentApiTokenConfigured: Boolean(process.env.TEMP_NUMBERS_API_TOKEN?.trim()),
      urls: {
        site: process.env.TEMP_NUMBERS_BASE_URL ?? 'https://blue-sms.net',
        api: process.env.BLUE_SMS_API_BASE_URL ?? 'https://api.blue-sms.net',
        agentApi: process.env.BLUE_SMS_AGENT_API_BASE_URL ?? 'https://agent-api.blue-sms.net',
      },
      readyForNumberAdder,
      note: 'OTP forwarder and SSH/webhook are deferred until those inputs exist.',
    },
    null,
    2,
  ),
);
process.exit(readyForNumberAdder ? 0 : 1);
