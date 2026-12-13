import { describe, expect, it } from 'vitest';
import { linkedFixture, owner } from './helpers/setup.js';

async function allocateBatch(env: Awaited<ReturnType<typeof linkedFixture>>, key = 'menu-1') {
  return env.s.allocations.allocate(env.emma, 27641, key);
}

describe('OTP gate', () => {
  it('allows the first batch when the client has no previous batch', async () => {
    const env = await linkedFixture();
    const d = await env.s.otp.evaluate({ id: 82849, username: 'Emmanuelle' });
    expect(d).toMatchObject({ allowed: true, reason: 'no_previous' });
  });

  it('blocks below the gate, allows at and above it (counted on the previous batch only)', async () => {
    const env = await linkedFixture();
    const { allocation } = await allocateBatch(env);
    const client = { id: 82849, username: 'Emmanuelle' };

    for (let i = 0; i < 19; i++) env.gw.receiveSms(allocation.numbers[i % 5]!, new Date(Date.now() + 1000));
    expect(await env.s.otp.evaluate(client)).toMatchObject({ allowed: false, reason: 'restricted', count: 19, gate: 20 });

    // CDR results are cached briefly; a new SMS is seen once the cache is bypassed (new batch / expiry).
    await env.s.coord.del(`otp:cdr:82849:${allocation.id}`);
    env.gw.receiveSms(allocation.numbers[7]!, new Date(Date.now() + 2000));
    expect(await env.s.otp.evaluate(client)).toMatchObject({ allowed: true, reason: 'met', count: 20 });

    await env.s.coord.del(`otp:cdr:82849:${allocation.id}`);
    env.gw.receiveSms(allocation.numbers[8]!, new Date(Date.now() + 3000));
    expect(await env.s.otp.evaluate(client)).toMatchObject({ allowed: true, count: 21 });
  });

  it('ignores SMS on numbers outside the previous batch and SMS before it was allocated', async () => {
    const env = await linkedFixture();
    env.gw.addRange(99, 'Other', 5);
    const other = env.gw.numbers.find((n) => n.rangeName === 'Other')!;
    other.clientId = 82849;
    const { allocation } = await allocateBatch(env);
    for (let i = 0; i < 30; i++) env.gw.receiveSms(other.number, new Date(Date.now() + 1000));
    for (let i = 0; i < 30; i++) env.gw.receiveSms(allocation.numbers[0]!, new Date(Date.now() - 60_000));
    expect(await env.s.otp.evaluate({ id: 82849, username: 'Emmanuelle' })).toMatchObject({ allowed: false, count: 0 });
  });

  it('counts webhook SMS without calling the CDR when the gate is already met', async () => {
    const env = await linkedFixture();
    const { allocation } = await allocateBatch(env);
    for (let i = 0; i < 20; i++) {
      await env.s.otp.recordWebhookSms({ clientId: 82849, number: allocation.numbers[i]!, receivedAt: new Date(Date.now() + 1000), cli: 'Google' });
    }
    const calls = env.gw.cdrCalls;
    expect(await env.s.otp.evaluate({ id: 82849, username: 'Emmanuelle' })).toMatchObject({ allowed: true, reason: 'met' });
    expect(env.gw.cdrCalls).toBe(calls);
  });

  it('does not double count an SMS seen by both the webhook and the CDR', async () => {
    const env = await linkedFixture();
    const { allocation } = await allocateBatch(env);
    const at = new Date(Date.now() + 1000);
    for (let i = 0; i < 10; i++) {
      env.gw.receiveSms(allocation.numbers[i]!, at, 'Google');
      await env.s.otp.recordWebhookSms({ clientId: 82849, number: allocation.numbers[i]!, receivedAt: at, cli: 'Google' });
    }
    expect(await env.s.otp.evaluate({ id: 82849, username: 'Emmanuelle' })).toMatchObject({ allowed: false, count: 10 });
  });

  it('fails closed with BACKEND_UNAVAILABLE (not "generate more SMS") when the CDR is down', async () => {
    const env = await linkedFixture();
    await allocateBatch(env);
    env.gw.failCdr = true;
    await expect(env.s.otp.evaluate({ id: 82849, username: 'Emmanuelle' })).rejects.toMatchObject({ code: 'BACKEND_UNAVAILABLE' });
  });

  it('a stored gate of 0 (legacy data) disables the restriction; admins can only set 1 or more', async () => {
    const env = await linkedFixture();
    await allocateBatch(env);
    await expect(env.s.settings.setOtpGate(owner, 0)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await env.s.store.settings.update({ otpGate: 0 });
    expect(await env.s.otp.evaluate({ id: 82849, username: 'Emmanuelle' })).toMatchObject({ allowed: true, reason: 'gate_disabled' });
  });

  it('imports the previous batch from the panel after migrating from the old bot', async () => {
    const env = await linkedFixture();
    const nums = env.gw.numbers.slice(0, 40);
    nums.forEach((n) => (n.clientId = 82849));
    env.gw.bulk.set('emmanuelle', {
      allocatedAt: new Date(Date.now() - 3600_000),
      clientUsername: 'Emmanuelle',
      numbers: nums.map((n) => n.number),
      rangeName: nums[0]!.rangeName,
    });
    const client = { id: 82849, username: 'Emmanuelle' };
    expect(await env.s.otp.evaluate(client)).toMatchObject({ allowed: false, reason: 'restricted', count: 0 });
    for (let i = 0; i < 20; i++) env.gw.receiveSms(nums[i]!.number, new Date());
    await env.s.coord.del(`otp:cdr:82849:${(await env.s.store.allocations.latestSucceeded(82849))!.id}`);
    expect(await env.s.otp.evaluate(client)).toMatchObject({ allowed: true, reason: 'met' });
  });

  describe('admin override', () => {
    it('one-time override allows exactly one more batch, then the gate applies again', async () => {
      const env = await linkedFixture();
      await allocateBatch(env, 'm1');
      await expect(env.s.allocations.allocate(env.emma, 27641, 'm2')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });

      await env.s.clients.setOtpOverride(owner, 1001, 'once');
      const r = await env.s.allocations.allocate(env.emma, 27641, 'm3');
      expect(r.allocation.otpOverrideUsed).toBe(true);
      expect((await env.s.store.overrides.get(82849))?.otpOverride).toBe('none');
      await expect(env.s.allocations.allocate(env.emma, 27641, 'm4')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
    });

    it('permanent override exempts the client until removed', async () => {
      const env = await linkedFixture();
      await env.s.clients.setOtpOverride(owner, 1001, 'always');
      await allocateBatch(env, 'm1');
      await allocateBatch(env, 'm2');
      await env.s.clients.setOtpOverride(owner, 1001, 'none');
      await expect(allocateBatch(env, 'm3')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
    });

    it('only admins can set overrides', async () => {
      const env = await linkedFixture();
      await expect(env.s.clients.setOtpOverride(env.brut, 1001, 'always')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    });
  });
});

describe('previous batch taken back on the panel (option A)', () => {
  const emmaRef = { id: 82849, username: 'Emmanuelle' };

  it('allows the next batch when the client holds none of the previous batch any more', async () => {
    const env = await linkedFixture();
    const { allocation } = await env.s.allocations.allocate(env.emma, 27641, 'a');
    await expect(env.s.allocations.allocate(env.emma, 27641, 'b')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });

    env.gw.takeBack(allocation.numbers);
    const cdrBefore = env.gw.cdrCalls;
    expect(await env.s.otp.evaluate(emmaRef)).toMatchObject({ allowed: true, reason: 'released', count: 0 });
    expect(env.gw.cdrCalls).toBe(cdrBefore); // decided without the slow SMS report

    const next = await env.s.allocations.allocate(env.emma, 27641, 'c');
    expect(next.allocation.allocated).toBe(40);
    // the new batch is held, so the normal limit applies to it again
    await expect(env.s.allocations.allocate(env.emma, 27641, 'd')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
  });

  it('keeps the limit while the client still holds part of the previous batch', async () => {
    const env = await linkedFixture();
    const { allocation } = await env.s.allocations.allocate(env.emma, 27641, 'a');
    env.gw.takeBack(allocation.numbers.slice(1)); // one number still theirs
    expect(await env.s.otp.evaluate(emmaRef)).toMatchObject({ allowed: false, reason: 'restricted' });
  });

  it('applies to batches imported from the old bot as well', async () => {
    const env = await linkedFixture();
    const nums = env.gw.numbers.slice(0, 40);
    env.gw.bulk.set('emmanuelle', { allocatedAt: new Date(Date.now() - 3600_000), clientUsername: 'Emmanuelle', numbers: nums.map((n) => n.number), rangeName: null });
    // nothing assigned to her on the panel any more
    expect(await env.s.otp.evaluate(emmaRef)).toMatchObject({ allowed: true, reason: 'released' });
  });

  it('never allows automatically when the panel cannot be asked (falls back to the normal limit)', async () => {
    const env = await linkedFixture();
    const { allocation } = await env.s.allocations.allocate(env.emma, 27641, 'a');
    env.gw.takeBack(allocation.numbers);
    env.gw.failClientNumbers = true;
    expect(await env.s.otp.evaluate(emmaRef)).toMatchObject({ allowed: false, reason: 'restricted' });
  });

  it('SMS already counted still win: a met limit is reported as met', async () => {
    const env = await linkedFixture();
    const { allocation } = await env.s.allocations.allocate(env.emma, 27641, 'a');
    for (let i = 0; i < 20; i++) {
      await env.s.otp.recordWebhookSms({ clientId: 82849, number: allocation.numbers[i]!, receivedAt: new Date(Date.now() + 1000), cli: 'x' });
    }
    env.gw.takeBack(allocation.numbers);
    expect(await env.s.otp.evaluate(emmaRef)).toMatchObject({ allowed: true, reason: 'met' });
  });

  it('a one-time override is still used first, as before', async () => {
    const env = await linkedFixture();
    const { allocation } = await env.s.allocations.allocate(env.emma, 27641, 'a');
    env.gw.takeBack(allocation.numbers);
    await env.s.clients.setOtpOverride(owner, 1001, 'once');
    expect(await env.s.otp.evaluate(emmaRef)).toMatchObject({ allowed: true, reason: 'override_once' });
  });

  it('does not apply to dry-run batches (they were never really assigned)', async () => {
    const env = await linkedFixture({ mode: 'dry_run' });
    await env.s.allocations.allocate(env.emma, 27641, 'a');
    await expect(env.s.allocations.allocate(env.emma, 27641, 'b')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
  });

  it('shows the reason in the admin client profile', async () => {
    const env = await linkedFixture();
    const { allocation } = await env.s.allocations.allocate(env.emma, 27641, 'a');
    env.gw.takeBack(allocation.numbers);
    const p = await env.s.clients.profile(owner, 1001);
    expect(p.otp).toMatchObject({ allowed: true, reason: 'released' });
  });
});
