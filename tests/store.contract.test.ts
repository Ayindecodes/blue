import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryStore } from '../src/store/memory/memoryStore.js';
import { migrate } from '../src/store/pg/migrate.js';
import { createPgStore } from '../src/store/pg/pgStore.js';
import type { Store } from '../src/store/types.js';

/**
 * The same behavioural contract for both stores. The Postgres variant runs when
 * TEST_DATABASE_URL points at a disposable database (it truncates all tables).
 */
const pgUrl = process.env.TEST_DATABASE_URL;
let pool: pg.Pool | null = null;

const factories: Array<[string, () => Promise<Store>]> = [['memory', async () => createMemoryStore()]];
if (pgUrl) {
  factories.push([
    'postgres',
    async () => {
      pool ??= new pg.Pool({ connectionString: pgUrl });
      await migrate(pool);
      await pool.query(
        'TRUNCATE telegram_accounts, client_overrides, settings, range_configs, telegram_groups, telegram_admins, allocations, sms_events, otp_channels, otp_messages, audit_logs RESTART IDENTITY',
      );
      return createPgStore(pool);
    },
  ]);
}
afterAll(async () => {
  await pool?.end();
});

describe.each(factories)('%s store', (_name, make) => {
  let store: Store;
  beforeEach(async () => {
    store = await make();
  });

  const link = (tg: number, clientId: number, clientUsername = `c${clientId}`) =>
    store.accounts.link({ telegramUserId: tg, telegramUsername: `tg${tg}`, clientId, clientUsername });

  it('links atomically: one active Telegram user per client, one client per Telegram user', async () => {
    await link(1, 100);
    const { displaced } = await link(2, 100);
    expect(displaced.map((a) => a.telegramUserId)).toEqual([1]);
    expect((await store.accounts.findByTelegramId(1))?.status).toBe('unlinked');
    expect((await store.accounts.findActiveByClientId(100))?.telegramUserId).toBe(2);
    await link(2, 200);
    expect(await store.accounts.findActiveByClientId(100)).toBeNull();
    expect((await store.accounts.findByTelegramId(2))?.clientId).toBe(200);
    expect(await store.accounts.count('active')).toBe(1);
  });

  it('searches by Telegram id/username and client id/username', async () => {
    await link(111, 82849, 'Emmanuelle');
    for (const q of ['111', '82849', 'emman', '@tg111']) {
      expect((await store.accounts.search(q, 5)).map((a) => a.telegramUserId)).toEqual([111]);
    }
    expect(await store.accounts.search('100%_', 5)).toEqual([]);
  });

  it('allocation request keys are idempotent', async () => {
    const input = { requestKey: 'k1', telegramUserId: 1, clientId: 100, clientUsername: 'c', rangeName: 'R', rangeId: 5, requested: 40, source: 'bot' as const };
    const a = await store.allocations.createPending(input);
    const b = await store.allocations.createPending(input);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.allocation.id).toBe(a.allocation.id);
    await store.allocations.succeed(a.allocation.id, { allocated: 2, numbers: ['1', '2'], payout: 0.007, rangeId: 5, otpOverrideUsed: false });
    expect((await store.allocations.latestSucceeded(100))?.numbers).toEqual(['1', '2']);
    expect(await store.allocations.countSucceeded(100)).toBe(1);
    expect(await store.allocations.listAllocatedNumbers({ source: 'bot' })).toEqual(expect.arrayContaining(['1', '2']));
  });

  it('latestSucceeded excludes dry runs unless asked, and panel imports are idempotent', async () => {
    const p = await store.allocations.createPending({ requestKey: 'd', telegramUserId: 1, clientId: 7, clientUsername: 'c', rangeName: 'R', rangeId: 1, requested: 1, source: 'dry_run' });
    await store.allocations.succeed(p.allocation.id, { allocated: 1, numbers: ['9'], payout: 0.007, rangeId: 1, otpOverrideUsed: false });
    expect(await store.allocations.latestSucceeded(7)).toBeNull();
    expect((await store.allocations.latestSucceeded(7, { includeDryRun: true }))?.numbers).toEqual(['9']);
    const at = new Date('2026-10-07T15:54:01Z');
    const i1 = await store.allocations.importPanelAllocation({ clientId: 8, clientUsername: 'x', rangeName: null, numbers: ['1'], allocatedAt: at });
    const i2 = await store.allocations.importPanelAllocation({ clientId: 8, clientUsername: 'x', rangeName: null, numbers: ['1'], allocatedAt: at });
    expect(i2.id).toBe(i1.id);
    expect((await store.allocations.latestSucceeded(8))?.completedAt?.toISOString()).toBe(at.toISOString());
  });

  it('fails stale pending allocations', async () => {
    await store.allocations.createPending({ requestKey: 's', telegramUserId: 1, clientId: 1, clientUsername: 'c', rangeName: null, rangeId: null, requested: 1, source: 'bot' });
    expect(await store.allocations.failStalePending(new Date(Date.now() + 1000))).toBe(1);
  });

  it('overrides: patch semantics and one-time consumption', async () => {
    await store.overrides.upsert(5, { numberLimit: 60 }, 1);
    await store.overrides.upsert(5, { otpOverride: 'once' }, 1);
    expect(await store.overrides.get(5)).toMatchObject({ numberLimit: 60, otpOverride: 'once' });
    expect(await store.overrides.consumeOnceOverride(5)).toBe(true);
    expect(await store.overrides.consumeOnceOverride(5)).toBe(false);
    await store.overrides.upsert(5, { numberLimit: null }, 1);
    expect(await store.overrides.get(5)).toMatchObject({ numberLimit: null, otpOverride: 'none' });
    expect(await store.overrides.countNumberLimitOverrides()).toBe(0);
  });

  it('settings: seed does not overwrite, update does', async () => {
    await store.settings.seed({ botEnabled: false, numbersPerAdd: 40, otpGate: 20, defaultPayout: 0.007 });
    await store.settings.update({ otpGate: 25 });
    await store.settings.seed({ botEnabled: true, numbersPerAdd: 1, otpGate: 1, defaultPayout: 1 });
    expect(await store.settings.get()).toEqual({ botEnabled: false, numbersPerAdd: 40, otpGate: 25, defaultPayout: 0.007, otpUnlockAllAt: null, payoutRules: [] });
    await store.settings.update({ otpUnlockAllAt: '2026-10-08T00:00:00.000Z' });
    expect((await store.settings.get()).otpUnlockAllAt).toBe('2026-10-08T00:00:00.000Z');
  });

  it('range configs keep unspecified fields', async () => {
    await store.ranges.upsert('R', { payout: 0.008 });
    await store.ranges.upsert('R', { enabled: false });
    expect(await store.ranges.get('R')).toMatchObject({ payout: 0.008, enabled: false });
    await store.ranges.upsert('R', { payout: null });
    expect(await store.ranges.get('R')).toMatchObject({ payout: null, enabled: false });
  });

  it('admins: the owner row cannot be removed', async () => {
    await store.admins.upsert({ telegramUserId: 1, username: null, role: 'owner', addedBy: null });
    await store.admins.upsert({ telegramUserId: 2, username: 'a', role: 'admin', addedBy: 1 });
    expect(await store.admins.remove(1)).toBe(false);
    expect(await store.admins.remove(2)).toBe(true);
    expect((await store.admins.list()).map((a) => a.telegramUserId)).toEqual([1]);
  });

  it('sms events de-duplicate and count by batch and time', async () => {
    const t0 = new Date('2026-10-07T16:00:00Z');
    expect(await store.sms.record({ dedupeKey: 'a', clientId: 1, number: 'n1', receivedAt: t0 })).toBe(true);
    expect(await store.sms.record({ dedupeKey: 'a', clientId: 1, number: 'n1', receivedAt: t0 })).toBe(false);
    await store.sms.record({ dedupeKey: 'b', clientId: 1, number: 'n2', receivedAt: new Date('2026-10-07T15:00:00Z') });
    await store.sms.record({ dedupeKey: 'c', clientId: 2, number: 'n1', receivedAt: t0 });
    expect(await store.sms.countForNumbers(1, ['n1', 'n2'], new Date('2026-10-07T15:30:00Z'))).toBe(1);
  });

  it('audit log pages newest first', async () => {
    for (let i = 0; i < 3; i++) await store.audit.log({ actorTelegramId: 1, actorName: 'x', action: `a${i}`, target: null, before: null, after: { i } });
    const page = await store.audit.list({ offset: 0, limit: 2 });
    expect(page.total).toBe(3);
    expect(page.items.map((e) => e.action)).toEqual(['a2', 'a1']);
    expect(page.items[0]?.after).toEqual({ i: 2 });
  });
});
