/**
 * OTP forwarder entry: `node dist/otp/main.js` (needs OTP_BOT_TOKEN).
 *
 * Runs alongside the main bot, sharing its Postgres (and Redis if configured) and the same
 * admin roster. The main bot's SMS webhook posts into groups registered here.
 */
import { run, type RunnerHandle } from '@grammyjs/runner';
import { GrammyError } from 'grammy';
import Fastify from 'fastify';
import pg from 'pg';
import { loadOtpEnv, otpFooter } from '../config/env.js';
import { AuditService } from '../domain/audit.js';
import { AuthService } from '../domain/auth.js';
import { createLogger } from '../lib/logger.js';
import { migrate } from '../store/pg/migrate.js';
import { createPgStore } from '../store/pg/pgStore.js';
import { buildOtpBot, registerOtpCommands } from './bot.js';
import { OtpChannelService } from './channels.js';
import { OtpForwardService } from './forward.js';
import { TelegramPublisher } from './publisher.js';

const env = loadOtpEnv();
const logger = createLogger(env.LOG_LEVEL).child({ service: 'blue-sms-otp' });

const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 5 });
await migrate(pool, (m) => logger.info(m));
const store = createPgStore(pool);

const audit = new AuditService(store, logger);
const auth = new AuthService(store, audit, {
  ownerTelegramId: env.OWNER_TELEGRAM_ID,
  ownerClaimCode: env.OWNER_CLAIM_CODE,
});
await auth.bootstrapOwner();

const channels = new OtpChannelService(store, auth, audit);
const publisher = new TelegramPublisher(env.OTP_BOT_TOKEN, store, logger, env.OTP_SEND_INTERVAL_MS);
const forward = new OtpForwardService(store, publisher, logger, otpFooter(env));

const bot = buildOtpBot(env.OTP_BOT_TOKEN, {
  channels,
  auth,
  logger,
  brandName: env.BRAND_NAME,
});

const http = Fastify({ logger: false });
http.get('/health', async () => {
  const groups = await store.otpChannels.listActive();
  return {
    ok: true,
    service: 'blue-sms-otp',
    instance: env.INSTANCE_ID ?? null,
    ownerClaimed: auth.ownerTelegramId !== null,
    otpGroups: groups.length,
  };
});
await http.listen({ port: env.OTP_HTTP_PORT, host: '0.0.0.0' });

async function assertSoleConsumer(): Promise<void> {
  try {
    for (let i = 0; i < 3; i++) await bot.api.getUpdates({ timeout: 3, limit: 1 });
  } catch (err) {
    if (err instanceof GrammyError && err.error_code === 409) {
      logger.fatal({ description: err.description }, 'Another process is already receiving updates for the OTP bot token; not starting.');
      await http.close().catch(() => undefined);
      await store.close().catch(() => undefined);
      process.exit(2);
    }
    throw err;
  }
}

await bot.init();
await assertSoleConsumer();
await registerOtpCommands(bot).catch((err) => logger.warn({ err }, 'setMyCommands failed'));

const runner: RunnerHandle = run(bot, {
  runner: { silent: true, fetch: { allowed_updates: ['message', 'my_chat_member'] } },
});
runner.task()?.catch((err) => {
  logger.fatal({ err }, 'OTP update loop failed; stopping.');
  void shutdown('runner-error', 2);
});
logger.info(
  { bot: bot.botInfo.username, port: env.OTP_HTTP_PORT, brand: env.BRAND_NAME, instance: env.INSTANCE_ID ?? null },
  'OTP forwarder ready (groups via /otphere; SMS via main bot webhook)',
);
if (auth.ownerTelegramId === null) logger.warn('No owner yet: claim ownership on the main bot first, or set OWNER_TELEGRAM_ID');

// Periodic cleanup of old dedupe keys (bodies are never stored).
const cleanupTimer = setInterval(() => {
  void forward.cleanup(env.OTP_RETENTION_DAYS).then(
    (n) => {
      if (n > 0) logger.info({ removed: n }, 'OTP dedupe log cleaned');
    },
    (err) => logger.warn({ err }, 'OTP cleanup failed'),
  );
}, 60 * 60_000);
cleanupTimer.unref();

let stopping = false;
async function shutdown(signal: string, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'OTP forwarder shutting down');
  clearInterval(cleanupTimer);
  if (runner.isRunning()) await runner.stop().catch(() => undefined);
  await http.close().catch(() => undefined);
  await store.close().catch(() => undefined);
  process.exit(exitCode);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
