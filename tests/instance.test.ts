import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv, normaliseTelegramGroupId } from '../src/config/env.js';
import { createServices, initialiseServices } from '../src/domain/services.js';
import { MemoryCoordination } from '../src/infra/coordination.js';
import { silentLogger } from '../src/lib/logger.js';
import { createMemoryStore } from '../src/store/memory/memoryStore.js';
import { configureBrand, errorText, T } from '../src/telegram/texts.js';
import { FakeGateway } from './helpers/fakeGateway.js';
import { Harness } from './helpers/telegramHarness.js';

const CODE = 'ACME-7F3K-9QX2';
const CLIENT_OWNER = { id: 5551, username: 'acme_boss' };
const STRANGER = { id: 5552, username: 'stranger' };

/** A new client instance: no fixed owner, only a claim code. */
async function unclaimedInstance(store = createMemoryStore()) {
  const s = createServices({
    store,
    coord: new MemoryCoordination(),
    gateway: new FakeGateway(),
    logger: silentLogger,
    config: { ownerClaimCode: CODE, mode: 'live', payterm: '7/1', defaults: { botEnabled: true, numbersPerAdd: 40, otpGate: 20, defaultPayout: 0.007 } },
  });
  await initialiseServices(s);
  return { s, store, h: new Harness(s) };
}

describe('owner claim (new client instances)', () => {
  it('starts without an owner; nobody is admin', async () => {
    const { s, h } = await unclaimedInstance();
    expect(s.auth.ownerTelegramId).toBeNull();
    await h.send(STRANGER, 'private', '/admin');
    expect(h.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
  });

  it('a wrong code does nothing; the right code makes that user the owner, once', async () => {
    const { s, h } = await unclaimedInstance();
    await h.send(STRANGER, 'private', '/claim WRONG-CODE');
    expect(h.lastText()).toContain('not valid');
    expect(s.auth.ownerTelegramId).toBeNull();

    const msgId = await h.send(CLIENT_OWNER, 'private', `/claim ${CODE}`);
    expect(h.lastText()).toContain('You are now the owner of this bot');
    expect(h.calls.some((c) => c.method === 'deleteMessage' && c.payload.message_id === msgId)).toBe(true);
    expect(s.auth.ownerTelegramId).toBe(CLIENT_OWNER.id);

    await h.send(STRANGER, 'private', `/claim ${CODE}`);
    expect(h.lastText()).toContain('already has an owner');
    expect(s.auth.ownerTelegramId).toBe(CLIENT_OWNER.id);
  });

  it('the claimed owner has the full admin panel, including adding admins', async () => {
    const { s, h } = await unclaimedInstance();
    await h.send(CLIENT_OWNER, 'private', `/claim ${CODE}`);
    await h.send(CLIENT_OWNER, 'private', '/admin');
    expect(h.lastText()).toContain('Admin Panel');
    expect(h.lastText()).toContain(`Owner: <code>${CLIENT_OWNER.id}</code>`);
    await s.auth.addAdmin({ id: CLIENT_OWNER.id, username: 'acme_boss', displayName: null }, { telegramUserId: 777, username: 'helper' });
    expect(await s.auth.isAdmin(777)).toBe(true);
  });

  it('the claimed owner survives a restart', async () => {
    const store = createMemoryStore();
    const first = await unclaimedInstance(store);
    await first.h.send(CLIENT_OWNER, 'private', `/claim ${CODE}`);
    const restarted = await unclaimedInstance(store);
    expect(restarted.s.auth.ownerTelegramId).toBe(CLIENT_OWNER.id);
    await restarted.h.send(STRANGER, 'private', `/claim ${CODE}`);
    expect(restarted.s.auth.ownerTelegramId).toBe(CLIENT_OWNER.id);
  });

  it('claim attempts are rate limited', async () => {
    const { s, h } = await unclaimedInstance();
    for (let i = 0; i < 5; i++) await h.send(STRANGER, 'private', `/claim GUESS-${i}`);
    await h.send(STRANGER, 'private', `/claim ${CODE}`);
    expect(h.lastText()).toContain('Too many attempts');
    expect(s.auth.ownerTelegramId).toBeNull();
  });

  it('/claim is ignored in groups', async () => {
    const { s, h } = await unclaimedInstance();
    await h.send(CLIENT_OWNER, { id: -100555, type: 'supergroup', title: 'g' }, `/claim ${CODE}`);
    expect(s.auth.ownerTelegramId).toBeNull();
  });
});

describe('brand name', () => {
  afterEach(() => configureBrand('Blue SMS'));

  it('appears in user-facing texts', () => {
    configureBrand('Acme Numbers');
    expect(T.welcome).toBe('👋 <b>Welcome to Acme Numbers.</b>');
    expect(T.linkStart).toContain('Welcome to Acme Numbers.');
    expect(T.help).toContain('<b>Acme Numbers Bot</b>');
    expect(T.groupOnly).toContain('Acme Numbers group');
    expect(errorText('BACKEND_UNAVAILABLE')).toContain('Acme Numbers auth/backend is not responding');
    expect(JSON.stringify([T.welcome, T.help, T.linkStart, T.groupOnly])).not.toContain('Blue SMS');
  });

  it('is escaped for HTML', () => {
    configureBrand('<b>Evil</b>');
    expect(T.welcome).toContain('&lt;b&gt;Evil&lt;/b&gt;');
  });
});

describe('instance configuration', () => {
  const base = {
    TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJ',
    TEMP_NUMBERS_AGENT_USERNAME: 'agent',
    TEMP_NUMBERS_AGENT_PASSWORD: 'pw',
    DATABASE_URL: 'postgres://x',
  };

  it('requires an owner ID or a claim code', () => {
    expect(() => loadEnv({ ...base })).toThrow('Set OWNER_TELEGRAM_ID or OWNER_CLAIM_CODE');
    expect(loadEnv({ ...base, OWNER_TELEGRAM_ID: '7636223793' }).OWNER_TELEGRAM_ID).toBe(7636223793);
    expect(loadEnv({ ...base, OWNER_TELEGRAM_ID: '', OWNER_CLAIM_CODE: CODE }).OWNER_CLAIM_CODE).toBe(CODE);
  });

  it('defaults target Blue SMS', () => {
    const env = loadEnv({ ...base, OWNER_TELEGRAM_ID: '1' });
    expect(env.BRAND_NAME).toBe('Blue SMS');
    expect(env.INSTANCE_ID).toBeUndefined();
    expect(env.TEMP_NUMBERS_BASE_URL).toBe('https://blue-sms.net');
    expect(env.BLUE_SMS_AGENT_API_BASE_URL).toBe('https://agent-api.blue-sms.net');
    expect(env.TEMP_NUMBERS_PAYTERM).toBe('7/1');
  });

  it('accepts BOT_TOKEN as TELEGRAM_BOT_TOKEN alias', () => {
    const env = loadEnv({
      BOT_TOKEN: '999888:ABCDEFGHIJ',
      TEMP_NUMBERS_AGENT_USERNAME: 'agent',
      TEMP_NUMBERS_AGENT_PASSWORD: 'pw',
      DATABASE_URL: 'postgres://x',
      OWNER_TELEGRAM_ID: '1',
    });
    expect(env.TELEGRAM_BOT_TOKEN).toBe('999888:ABCDEFGHIJ');
  });

  it('defaults OTP poll off so number-adder can run alone', () => {
    const env = loadEnv({ ...base, OWNER_TELEGRAM_ID: '1' });
    expect(env.OTP_POLL_ENABLED).toBe(false);
    expect(loadEnv({ ...base, OWNER_TELEGRAM_ID: '1', OTP_POLL_ENABLED: 'true' }).OTP_POLL_ENABLED).toBe(true);
  });

  it('keeps Agent API token optional', () => {
    const env = loadEnv({ ...base, OWNER_TELEGRAM_ID: '1' });
    expect(env.TEMP_NUMBERS_API_TOKEN).toBeUndefined();
  });
});

describe('normaliseTelegramGroupId', () => {
  it('maps positive ids to -100… supergroup form', () => {
    expect(normaliseTelegramGroupId('5587633825')).toBe(-1005587633825);
    expect(normaliseTelegramGroupId(5587633825)).toBe(-1005587633825);
  });

  it('keeps negative chat ids as-is', () => {
    expect(normaliseTelegramGroupId('-1005587633825')).toBe(-1005587633825);
    expect(normaliseTelegramGroupId(-4815162342)).toBe(-4815162342);
  });
});

