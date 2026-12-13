import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServices, initialiseServices, type Services } from '../src/domain/services.js';
import { RedisCoordination, withLock } from '../src/infra/coordination.js';
import { silentLogger } from '../src/lib/logger.js';
import { migrate } from '../src/store/pg/migrate.js';
import { createPgStore } from '../src/store/pg/pgStore.js';
import { FakeGateway } from './helpers/fakeGateway.js';
import { actor, OWNER_ID } from './helpers/setup.js';

/**
 * Full allocation path on real Postgres + Redis (fake panel). Runs when both
 * TEST_INTEGRATION_DATABASE_URL and TEST_REDIS_URL are set. Uses its own database because test
 * files run in parallel and each suite truncates its tables.
 */
const pgUrl = process.env.TEST_INTEGRATION_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;

describe.runIf(pgUrl && redisUrl)('integration: Postgres + Redis', () => {
  let pool: pg.Pool;
  let redis: Redis;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: pgUrl });
    await migrate(pool);
    redis = new Redis(redisUrl!);
  });
  afterAll(async () => {
    await pool.end();
    redis.disconnect();
  });

  async function fresh(): Promise<{ s: Services; gw: FakeGateway }> {
    await pool.query(
      'TRUNCATE telegram_accounts, client_overrides, settings, range_configs, telegram_groups, telegram_admins, allocations, sms_events, audit_logs RESTART IDENTITY',
    );
    const prefix = `test:${Date.now()}:${Math.random()}:`;
    const gw = new FakeGateway();
    const s = createServices({
      store: createPgStore(pool),
      coord: new RedisCoordination(redis, prefix),
      gateway: gw,
      logger: silentLogger,
      config: { ownerTelegramId: OWNER_ID, mode: 'live', payterm: '7/1', defaults: { botEnabled: true, numbersPerAdd: 40, otpGate: 20, defaultPayout: 0.007 } },
    });
    await initialiseServices(s);
    return { s, gw };
  }

  it('redis locks are exclusive and released', async () => {
    const coord = new RedisCoordination(redis, `lk:${Date.now()}:`);
    const a = await coord.tryLock('x', 5000);
    expect(a).not.toBeNull();
    expect(await coord.tryLock('x', 5000)).toBeNull();
    await a!.release();
    const order: number[] = [];
    await Promise.all([1, 2, 3].map((i) => withLock(coord, 'y', { ttlMs: 5000, waitMs: 5000 }, async () => {
      order.push(i);
      await new Promise((r) => setTimeout(r, 30));
      order.push(-i);
    })));
    // critical sections never interleave
    for (let i = 0; i < order.length; i += 2) expect(order[i]).toBe(-order[i + 1]!);
  });

  it('redis rate limit and setIfAbsent', async () => {
    const coord = new RedisCoordination(redis, `rl:${Date.now()}:`);
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await coord.hit('k', 3, 10_000)).allowed);
    expect(results).toEqual([true, true, true, false]);
    expect(await coord.setIfAbsent('once', '1', 10_000)).toBe(true);
    expect(await coord.setIfAbsent('once', '1', 10_000)).toBe(false);
  });

  it('concurrent allocations never share a number, and retries are idempotent', async () => {
    const { s, gw } = await fresh();
    gw.addRange(27641, 'Venezuela-Mov-50-16sep26-4', 100);
    const users = Array.from({ length: 6 }, (_, i) => ({ tg: 3000 + i, client: 90000 + i, name: `Client${i}` }));
    for (const u of users) {
      gw.addClient(u.client, u.name, 'pw');
      await s.accounts.linkWithCredentials(actor(u.tg), u.name, 'pw');
    }
    const results = await Promise.allSettled(users.map((u) => s.allocations.allocate(actor(u.tg), 27641, `menu-${u.tg}`)));
    const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.allocation] : []));
    const all = ok.flatMap((a) => a.numbers);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(100);
    for (const a of ok) expect(new Set(gw.ownersOf(a.numbers))).toEqual(new Set([a.clientId]));

    const winner = users.find((u) => ok.some((a) => a.clientId === u.client))!;
    const retry = await s.allocations.allocate(actor(winner.tg), 27641, `menu-${winner.tg}`);
    expect(retry.duplicate).toBe(true);
    expect(gw.allocateCalls).toHaveLength(ok.length);
  });

  it('OTP gate + one-time override round trip on Postgres', async () => {
    const { s, gw } = await fresh();
    gw.addRange(27641, 'Venezuela-Mov-50-16sep26-4', 200);
    gw.addClient(82849, 'Emmanuelle', 'pw');
    const emma = actor(1001, 'emma');
    await s.accounts.linkWithCredentials(emma, 'Emmanuelle', 'pw');
    const first = await s.allocations.allocate(emma, 27641, 'a');
    await expect(s.allocations.allocate(emma, 27641, 'b')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
    await s.clients.setOtpOverride(actor(OWNER_ID), 1001, 'once');
    await s.allocations.allocate(emma, 27641, 'c');
    await expect(s.allocations.allocate(emma, 27641, 'd')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
    for (let i = 0; i < 20; i++) await s.otp.recordWebhookSms({ clientId: 82849, number: (await s.store.allocations.latestSucceeded(82849))!.numbers[i]!, receivedAt: new Date(Date.now() + 1000), cli: 'x' });
    await expect(s.allocations.allocate(emma, 27641, 'e')).resolves.toMatchObject({ duplicate: false });
    expect(first.allocation.numbers).toHaveLength(40);
  });
});
