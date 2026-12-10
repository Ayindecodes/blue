/**
 * Lightweight production readiness printout (no secrets).
 * Prefer `npx tsx src/cli/checkInstance.ts` with a filled env.
 */
import 'dotenv/config';

const required = [
  'TELEGRAM_BOT_TOKEN',
  'TEMP_NUMBERS_AGENT_USERNAME',
  'TEMP_NUMBERS_AGENT_PASSWORD',
  'TEMP_NUMBERS_API_TOKEN',
  'DATABASE_URL',
  'SMS_WEBHOOK_SECRET',
  'OTP_BOT_TOKEN',
];

const missing = required.filter((k) => !process.env[k]?.trim());
const optional = ['TELEGRAM_ADMIN_BOT_TOKEN', 'REDIS_URL', 'OWNER_TELEGRAM_ID', 'OWNER_CLAIM_CODE', 'TEMP_NUMBERS_AGENT_ID'];

console.log(
  JSON.stringify(
    {
      brand: process.env.BRAND_NAME ?? 'Blue SMS',
      mode: process.env.ALLOCATION_MODE ?? 'dry_run',
      missingRequired: missing,
      presentOptional: optional.filter((k) => Boolean(process.env[k]?.trim())),
      urls: {
        site: process.env.TEMP_NUMBERS_BASE_URL ?? 'https://blue-sms.net',
        api: process.env.BLUE_SMS_API_BASE_URL ?? 'https://api.blue-sms.net',
        agentApi: process.env.BLUE_SMS_AGENT_API_BASE_URL ?? 'https://agent-api.blue-sms.net',
      },
      ready: missing.length === 0 && Boolean(process.env.OWNER_TELEGRAM_ID || process.env.OWNER_CLAIM_CODE),
    },
    null,
    2,
  ),
);
process.exit(missing.length === 0 ? 0 : 1);
