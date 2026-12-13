import { run, type RunnerHandle } from '@grammyjs/runner';
import { GrammyError } from 'grammy';
import { Redis } from 'ioredis';
import pg from 'pg';
import { loadEnv, normaliseTelegramGroupId, otpFooter } from './config/env.js';
import { createServices, initialiseServices } from './domain/services.js';
import { buildHttpServer } from './http/server.js';
import { MemoryCoordination, RedisCoordination, type Coordination } from './infra/coordination.js';
import { PanelMonitor } from './infra/panelMonitor.js';
import { createLogger } from './lib/logger.js';
import { OtpForwardService } from './otp/forward.js';
import { OtpMessagePoller } from './otp/poller.js';
import { TelegramPublisher } from './otp/publisher.js';
import { BlueSmsAgentApi } from './panel/agentApi.js';
import { PanelGateway } from './panel/gateway.js';
import { PanelClock } from './panel/time.js';
import { BlueSmsWebApi } from './panel/webApi.js';
import { BlueSmsWebAuth } from './panel/webAuth.js';
import { migrate } from './store/pg/migrate.js';
import { createPgStore } from './store/pg/pgStore.js';
import { buildBot, registerCommands, type BotOptions } from './telegram/bot.js';
import { configureBrand } from './telegram/texts.js';

const env = loadEnv();
configureBrand(env.BRAND_NAME);
const logger = createLogger(env.LOG_LEVEL);

const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });
await migrate(pool, (m) => logger.info(m));
const store = createPgStore(pool);

let coord: Coordination;
if (env.REDIS_URL) {
  const prefix = env.INSTANCE_ID ? `bluebot:${env.INSTANCE_ID}:` : 'bluebot:';
  coord = new RedisCoordination(new Redis(env.REDIS_URL, { maxRetriesPerRequest: 3 }), prefix);
} else {
  logger.warn('REDIS_URL not set: using in-memory locks/state. Run a single instance only.');
  coord = new MemoryCoordination();
}

const clock = new PanelClock(env.PANEL_UTC_OFFSET_MINUTES);
const webAuth = new BlueSmsWebAuth({
  apiBaseUrl: env.BLUE_SMS_API_BASE_URL,
  siteOrigin: env.TEMP_NUMBERS_BASE_URL,
  logger,
});
const webApi = new BlueSmsWebApi(webAuth, {
  apiBaseUrl: env.BLUE_SMS_API_BASE_URL,
  siteOrigin: env.TEMP_NUMBERS_BASE_URL,
  username: env.TEMP_NUMBERS_AGENT_USERNAME,
  password: env.TEMP_NUMBERS_AGENT_PASSWORD,
  logger,
});
const agentApi = env.TEMP_NUMBERS_API_TOKEN
  ? new BlueSmsAgentApi({
      baseUrl: env.BLUE_SMS_AGENT_API_BASE_URL,
      token: env.TEMP_NUMBERS_API_TOKEN,
      logger,
    })
  : null;
if (!agentApi) {
  logger.warn(
    'TEMP_NUMBERS_API_TOKEN not set: using web API (agent login) for stock/allocate. Prefer an Agent Developer API Bearer key when available.',
  );
}

const gateway = new PanelGateway(
  agentApi,
  webApi,
  webAuth,
  { username: env.TEMP_NUMBERS_AGENT_USERNAME, password: env.TEMP_NUMBERS_AGENT_PASSWORD },
  logger,
);

const services = createServices({
  store,
  coord,
  gateway,
  logger,
  config: {
    ownerTelegramId: env.OWNER_TELEGRAM_ID,
    ownerClaimCode: env.OWNER_CLAIM_CODE,
    mode: env.ALLOCATION_MODE,
    payterm: env.TEMP_NUMBERS_PAYTERM,
    userAddRateLimit: env.USER_ADD_RATE_LIMIT,
    userAddRateWindowMs: env.USER_ADD_RATE_WINDOW_MS,
    defaults: {
      botEnabled: false,
      numbersPerAdd: env.DEFAULT_NUMBERS_PER_ADD,
      otpGate: env.DEFAULT_OTP_GATE,
      defaultPayout: env.DEFAULT_PAYOUT,
    },
  },
});
await initialiseServices(services);

if (env.TELEGRAM_GROUP_ID) {
  try {
    const chatId = normaliseTelegramGroupId(env.TELEGRAM_GROUP_ID);
    const title = env.TELEGRAM_GROUP_TITLE?.trim() || `Group ${Math.abs(chatId)}`;
    const existing = await store.groups.get(chatId);
    if (!existing?.enabled) {
      await store.groups.upsert({
        chatId,
        title: existing?.title || title,
        enabled: true,
        addedBy: env.OWNER_TELEGRAM_ID ?? null,
      });
      logger.info({ chatId }, 'Seeded approved Telegram group from TELEGRAM_GROUP_ID');
    }
  } catch (err) {
    logger.warn({ err }, 'TELEGRAM_GROUP_ID could not be seeded; use /approvegroup in the live chat');
  }
}

const deps = { services, logger };
const separateAdmin = Boolean(env.TELEGRAM_ADMIN_BOT_TOKEN);
const userOpts: BotOptions = { user: true, admin: !separateAdmin, scope: 'user' };
const userBot = buildBot(env.TELEGRAM_BOT_TOKEN, deps, userOpts);
const bots = [{ bot: userBot, opts: userOpts }];
if (env.TELEGRAM_ADMIN_BOT_TOKEN) {
  const adminOpts: BotOptions = { user: false, admin: true, scope: 'admin' };
  bots.push({ bot: buildBot(env.TELEGRAM_ADMIN_BOT_TOKEN, deps, adminOpts), opts: adminOpts });
}

const panelMonitor = new PanelMonitor(gateway, logger);
panelMonitor.start();

let otpForward: OtpForwardService | null = null;
let otpPoller: OtpMessagePoller | null = null;
if (env.OTP_BOT_TOKEN) {
  const publisher = new TelegramPublisher(env.OTP_BOT_TOKEN, store, logger, env.OTP_SEND_INTERVAL_MS);
  otpForward = new OtpForwardService(store, publisher, logger, otpFooter(env), coord);
  logger.info('OTP forwarder enabled on SMS webhook (separate OTP bot process registers groups)');
  if (env.OTP_POLL_ENABLED) {
    otpPoller = new OtpMessagePoller(gateway, otpForward, logger, env.OTP_POLL_SECONDS);
    otpPoller.start();
  }
} else {
  logger.info('OTP_BOT_TOKEN not set: number-adder only (OTP forwarder deferred)');
}

const http = buildHttpServer({
  port: env.HTTP_PORT,
  services,
  logger,
  clock,
  webhookSecret: env.SMS_WEBHOOK_SECRET,
  agentId: env.TEMP_NUMBERS_AGENT_ID,
  instanceId: env.INSTANCE_ID,
  panelStatus: () => panelMonitor.current,
  otpForward,
});
await http.listen({ port: env.HTTP_PORT, host: '0.0.0.0' });
if (!env.SMS_WEBHOOK_SECRET) {
  logger.warn('SMS_WEBHOOK_SECRET not set: configure Agent API webhook or rely on OTP CDR poll');
}

async function assertSoleConsumer(bot: (typeof bots)[number]['bot']): Promise<void> {
  try {
    for (let i = 0; i < 3; i++) await bot.api.getUpdates({ timeout: 3, limit: 1 });
  } catch (err) {
    const description = err instanceof GrammyError ? err.description : String(err);
    if (err instanceof GrammyError && err.error_code === 409) {
      logger.fatal(
        { bot: bot.botInfo.username, description },
        'Another process is already receiving updates for this bot token (polling or webhook). Stop it first; not starting.',
      );
      panelMonitor.stop();
      otpPoller?.stop();
      await http.close().catch(() => undefined);
      await coord.close().catch(() => undefined);
      await store.close().catch(() => undefined);
      process.exit(2);
    }
    throw err;
  }
}

const redactToken = (text: string) => text.replace(/bot\d{6,}:[A-Za-z0-9_-]{20,}/g, 'bot<redacted>');

for (const { bot } of bots) {
  bot.api.config.use(async (prev, method, payload, signal) => {
    try {
      return await prev(method, payload, signal);
    } catch (err) {
      if (method === 'getUpdates' && !signal?.aborted && !(err instanceof GrammyError && err.error_code === 409)) {
        const cause = (err as { error?: { code?: string } }).error?.code;
        logger.warn({ bot: bot.botInfo?.username, cause, error: redactToken(String((err as Error).message)) }, 'Telegram getUpdates failed; retrying');
      }
      throw err;
    }
  });
}

const runners: RunnerHandle[] = [];
for (const { bot } of bots) {
  await bot.init();
  await assertSoleConsumer(bot);
}
for (const { bot, opts } of bots) {
  await registerCommands(bot, opts).catch((err) => logger.warn({ err }, 'setMyCommands failed'));
  const runner = run(bot, { runner: { silent: true, fetch: { allowed_updates: ['message', 'callback_query', 'my_chat_member'] } } });
  runner.task()?.catch((err) => {
    const conflict = err instanceof GrammyError && err.error_code === 409;
    logger.fatal({ err, bot: bot.botInfo.username }, conflict ? 'Another process started receiving updates for this bot; stopping.' : 'Update loop failed; stopping.');
    void shutdown(conflict ? 'conflict' : 'runner-error', 2);
  });
  runners.push(runner);
  logger.info({ bot: bot.botInfo.username, ...opts }, 'Telegram bot started');
}
logger.info(
  {
    mode: env.ALLOCATION_MODE,
    port: env.HTTP_PORT,
    brand: env.BRAND_NAME,
    instance: env.INSTANCE_ID ?? null,
    agentApi: Boolean(agentApi),
    otpPoll: Boolean(otpPoller),
  },
  'Blue SMS bot service ready',
);
if (services.auth.ownerTelegramId === null) logger.warn('No owner yet: waiting for /claim <code> in a private chat with the bot');

let stopping = false;
async function shutdown(signal: string, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'Shutting down');
  otpPoller?.stop();
  panelMonitor.stop();
  await Promise.allSettled(runners.map((r) => (r.isRunning() ? r.stop() : undefined)));
  await http.close().catch(() => undefined);
  await coord.close().catch(() => undefined);
  await store.close().catch(() => undefined);
  process.exit(exitCode);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
