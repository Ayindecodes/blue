import { describe, expect, it } from 'vitest';
import { actor, linkedFixture, owner } from './helpers/setup.js';

describe('allocation', () => {
  it('allocates the configured number of numbers to the linked client on the panel', async () => {
    const env = await linkedFixture();
    const r = await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    expect(r.duplicate).toBe(false);
    expect(r.allocation).toMatchObject({ status: 'succeeded', allocated: 40, requested: 40, clientId: 82849, rangeName: 'Venezuela-Mov-50-16sep26-4', payout: 0.007 });
    expect(new Set(env.gw.ownersOf(r.allocation.numbers))).toEqual(new Set([82849]));
    expect(env.gw.allocateCalls[0]).toMatchObject({ clientId: 82849, payout: 0.007, payterm: '7/1' });
  });

  it('uses the per-client number limit and the per-range payout', async () => {
    const env = await linkedFixture();
    await env.s.clients.setNumberLimit(owner, 1001, 10);
    await env.s.ranges.setPayout(owner, 27641, 0.009);
    const r = await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    expect(r.allocation.allocated).toBe(10);
    expect(env.gw.allocateCalls[0]?.payout).toBe(0.009);
  });

  it('a second request from the same user gets a new batch, not the numbers already allocated', async () => {
    const env = await linkedFixture();
    await env.s.store.settings.update({ otpGate: 0 });
    const first = await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    const second = await env.s.allocations.allocate(env.emma, 27641, 'menu-2');
    expect(second.duplicate).toBe(false);
    expect(second.allocation.numbers).toHaveLength(40);
    expect(second.allocation.numbers.filter((n) => first.allocation.numbers.includes(n))).toEqual([]);
    expect(new Set(env.gw.ownersOf(second.allocation.numbers))).toEqual(new Set([82849]));
  });

  it('does not resend numbers the client already holds when free-stock listing returns them again', async () => {
    const env = await linkedFixture();
    await env.s.store.settings.update({ otpGate: 0 });
    const first = await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    const held = first.allocation.numbers.map((number) => env.gw.numbers.find((n) => n.number === number)!);
    const original = env.gw.getUnallocatedNumbers.bind(env.gw);
    env.gw.getUnallocatedNumbers = async (rangeId, limit) => {
      const free = await original(rangeId, limit);
      const stale = held.slice(0, limit).map((n) => ({ ...n, clientId: 0 }));
      return [...stale, ...free].slice(0, limit);
    };
    const second = await env.s.allocations.allocate(env.emma, 27641, 'menu-2');
    expect(second.allocation.numbers.filter((n) => first.allocation.numbers.includes(n))).toEqual([]);
    expect(second.allocation.allocated).toBe(40);
  });

  it('returns the original result for a repeated request key (Telegram retry / double click)', async () => {
    const env = await linkedFixture();
    await env.s.clients.setOtpOverride(owner, 1001, 'always');
    const first = await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    const again = await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    expect(again.duplicate).toBe(true);
    expect(again.allocation.id).toBe(first.allocation.id);
    expect(env.gw.allocateCalls).toHaveLength(1);
  });

  it('a retried request returns the original batch even though the OTP gate now blocks new ones', async () => {
    const env = await linkedFixture();
    const first = await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    const retry = await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    expect(retry).toMatchObject({ duplicate: true, allocation: { id: first.allocation.id } });
    await expect(env.s.allocations.allocate(env.emma, 27641, 'menu-2')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
  });

  it('a request key cannot be replayed by another user', async () => {
    const env = await linkedFixture();
    await env.s.allocations.allocate(env.emma, 27641, 'menu-1');
    const other = await env.s.allocations.allocate(env.brut, 27641, 'menu-1');
    expect(other.duplicate).toBe(false);
    expect(other.allocation.clientId).toBe(82612);
  });

  it('a burst of clicks on the same menu button produces exactly one allocation', async () => {
    const env = await linkedFixture();
    await env.s.clients.setOtpOverride(owner, 1001, 'always');
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => env.s.allocations.allocate(env.emma, 27641, 'menu-1')));
    const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    expect(new Set(ok.map((r) => r.allocation.id)).size).toBe(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'DUPLICATE_REQUEST' });
    expect(env.gw.allocateCalls).toHaveLength(1);
  });

  it('two menus clicked at once by the same user: the second is checked after the first and hits the OTP gate', async () => {
    const env = await linkedFixture();
    const results = await Promise.allSettled([
      env.s.allocations.allocate(env.emma, 27641, 'menu-1'),
      env.s.allocations.allocate(env.emma, 15817, 'menu-2'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(['OTP_RESTRICTED', 'DUPLICATE_REQUEST']).toContain(rejected.reason.code);
    expect(env.gw.allocateCalls).toHaveLength(1);
  });

  it('never allocates the same number twice under concurrent requests from many users', async () => {
    const env = await linkedFixture();
    const users = Array.from({ length: 6 }, (_, i) => ({ id: 2000 + i, name: `User${i}` }));
    for (const u of users) {
      env.gw.addClient(u.id, u.name, 'pw');
      await env.s.accounts.linkWithCredentials(actor(u.id), u.name, 'pw');
    }
    // Range 27641 has 100 free numbers: 6 x 40 requested -> only the first 100 can be served.
    const results = await Promise.allSettled(users.map((u, i) => env.s.allocations.allocate(actor(u.id), 27641, `menu-${i}`)));
    const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.allocation] : []));
    const all = ok.flatMap((a) => a.numbers);
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(100);
    for (const a of ok) expect(new Set(env.gw.ownersOf(a.numbers))).toEqual(new Set([a.clientId]));
    const failed = results.filter((r) => r.status === 'rejected');
    for (const f of failed) expect(f).toMatchObject({ reason: { code: 'RANGE_EXHAUSTED' } });
  });

  it('reports a partial batch when the range has fewer numbers than requested', async () => {
    const env = await linkedFixture();
    env.gw.addRange(1, 'Small-Range', 7);
    const r = await env.s.allocations.allocate(env.emma, 1, 'menu-1');
    expect(r.allocation.allocated).toBe(7);
    expect(r.requested).toBe(40);
  });

  it('rejects exhausted, disabled and unknown ranges', async () => {
    const env = await linkedFixture();
    env.gw.addRange(2, 'Empty-Range', 0);
    await expect(env.s.allocations.allocate(env.emma, 2, 'a')).rejects.toMatchObject({ code: 'RANGE_EXHAUSTED' });
    await env.s.ranges.setEnabled(owner, 27641, false);
    await expect(env.s.allocations.allocate(env.emma, 27641, 'b')).rejects.toMatchObject({ code: 'RANGE_UNAVAILABLE' });
    await expect(env.s.allocations.allocate(env.emma, 424242, 'c')).rejects.toMatchObject({ code: 'RANGE_UNAVAILABLE' });
    expect(env.gw.allocateCalls).toHaveLength(0);
  });

  it('rejects when the bot is off, the user is not linked, suspended, or the client is inactive', async () => {
    const env = await linkedFixture();
    await expect(env.s.allocations.allocate(actor(4242), 27641, 'x')).rejects.toMatchObject({ code: 'NOT_LINKED' });
    await env.s.accounts.setSuspended(owner, 1002, true);
    await expect(env.s.allocations.allocate(env.brut, 27641, 'y')).rejects.toMatchObject({ code: 'USER_SUSPENDED' });
    env.gw.clients.get(82849)!.active = false;
    await expect(env.s.allocations.allocate(env.emma, 27641, 'z')).rejects.toMatchObject({ code: 'CLIENT_INACTIVE' });
    await env.s.settings.setBotEnabled(owner, false);
    await expect(env.s.allocations.allocate(env.emma, 27641, 'w')).rejects.toMatchObject({ code: 'BOT_DISABLED' });
    expect(env.gw.allocateCalls).toHaveLength(0);
  });

  it('refuses to allocate when the client payout would exceed the agent payout', async () => {
    const env = await linkedFixture();
    await env.s.settings.setDefaultPayout(owner, 0.05);
    await expect(env.s.allocations.allocate(env.emma, 27641, 'x')).rejects.toMatchObject({ code: 'PAYOUT_MISCONFIGURED' });
    expect(env.gw.allocateCalls).toHaveLength(0);
  });

  it('treats an API timeout as success when the panel shows the numbers were allocated', async () => {
    const env = await linkedFixture();
    env.gw.failNextAllocate = 'timeout_but_applied';
    const r = await env.s.allocations.allocate(env.emma, 27641, 'x');
    expect(r.allocation.allocated).toBe(40);
  });

  it('fails cleanly when the panel did not allocate, and allows a retry with the same menu', async () => {
    const env = await linkedFixture();
    env.gw.failNextAllocate = 'timeout_not_applied';
    await expect(env.s.allocations.allocate(env.emma, 27641, 'x')).rejects.toMatchObject({ code: 'BACKEND_TIMEOUT' });
    const retry = await env.s.allocations.allocate(env.emma, 27641, 'x');
    expect(retry.allocation.allocated).toBe(40);
  });

  it('only reports numbers the panel confirms (partial panel update)', async () => {
    const env = await linkedFixture();
    env.gw.allocateOnlyFirst = 25;
    const r = await env.s.allocations.allocate(env.emma, 27641, 'x');
    expect(r.allocation.allocated).toBe(25);
    expect(new Set(env.gw.ownersOf(r.allocation.numbers))).toEqual(new Set([82849]));
  });

  it('dry-run mode never calls the panel allocation endpoint', async () => {
    const env = await linkedFixture({ mode: 'dry_run' });
    const r = await env.s.allocations.allocate(env.emma, 27641, 'x');
    expect(r.dryRun).toBe(true);
    expect(r.allocation.source).toBe('dry_run');
    expect(r.allocation.numbers).toHaveLength(40);
    expect(env.gw.allocateCalls).toHaveLength(0);
    expect(env.gw.numbers.every((n) => n.clientId === 0)).toBe(true);
    // The OTP gate still applies to the simulated batch, so it can be tested end-to-end.
    await expect(env.s.allocations.allocate(env.emma, 27641, 'y')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
  });

  it('dry-run second request issues a new batch instead of the same simulated numbers', async () => {
    const env = await linkedFixture({ mode: 'dry_run' });
    await env.s.store.settings.update({ otpGate: 0 });
    const first = await env.s.allocations.allocate(env.emma, 27641, 'x');
    const second = await env.s.allocations.allocate(env.emma, 27641, 'y');
    expect(first.allocation.numbers).toHaveLength(40);
    expect(second.allocation.numbers).toHaveLength(40);
    expect(second.allocation.numbers.filter((n) => first.allocation.numbers.includes(n))).toEqual([]);
    expect(env.gw.allocateCalls).toHaveLength(0);
  });
});
