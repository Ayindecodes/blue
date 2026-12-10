import { describe, expect, it } from 'vitest';
import { parseNumberLimit, parseOtpGate, parsePayout } from '../src/domain/validation.js';
import { actor, linkedFixture, owner, OWNER_ID, setup } from './helpers/setup.js';

const stranger = actor(31337, 'stranger');

describe('admin authorisation', () => {
  it('rejects every admin operation for non-admins', async () => {
    const { s } = await linkedFixture();
    const ops = [
      () => s.dashboard.get(stranger),
      () => s.settings.setBotEnabled(stranger, false),
      () => s.settings.setNumbersPerAdd(stranger, 10),
      () => s.settings.setOtpGate(stranger, 1),
      () => s.settings.setDefaultPayout(stranger, 0.001),
      () => s.ranges.listForAdmin(stranger),
      () => s.ranges.setPayout(stranger, 27641, 0.001),
      () => s.ranges.setEnabled(stranger, 27641, false),
      () => s.accounts.list(stranger, 0, 10),
      () => s.accounts.search(stranger, 'emma'),
      () => s.accounts.adminUnlink(stranger, 1001),
      () => s.accounts.setSuspended(stranger, 1001, true),
      () => s.clients.profile(stranger, 1001),
      () => s.clients.setNumberLimit(stranger, 1001, 5),
      () => s.groups.approve(stranger, -100123, 'x'),
      () => s.auth.addAdmin(stranger, { telegramUserId: 31337, username: null }),
    ];
    for (const op of ops) await expect(op()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('admins can manage settings but only the owner can manage admins', async () => {
    const { s } = await setup();
    const admin = actor(42, 'admin');
    await s.auth.addAdmin(owner, { telegramUserId: 42, username: 'admin' });
    await s.settings.setNumbersPerAdd(admin, 60);
    expect((await s.settings.get()).numbersPerAdd).toBe(60);
    await expect(s.auth.addAdmin(admin, { telegramUserId: 43, username: null })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(s.auth.removeAdmin(admin, 42)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await s.auth.removeAdmin(owner, 42);
    await expect(s.settings.setNumbersPerAdd(admin, 10)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('the owner cannot be removed or demoted', async () => {
    const { s } = await setup();
    await expect(s.auth.removeAdmin(owner, OWNER_ID)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(s.auth.addAdmin(owner, { telegramUserId: OWNER_ID, username: null })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('records audit entries with before/after values', async () => {
    const { s } = await linkedFixture();
    await s.ranges.setPayout(owner, 27641, 0.007);
    await s.settings.setBotEnabled(owner, false);
    const { items } = await s.audit.list(0, 10);
    expect(items[0]).toMatchObject({ action: 'settings.bot_enabled', before: true, after: false, actorTelegramId: OWNER_ID });
    expect(items[1]).toMatchObject({ action: 'range.payout', target: 'Venezuela-Mov-50-16sep26-4', after: 0.007 });
  });
});

describe('range payout', () => {
  it('cannot exceed the agent payout of the range', async () => {
    const { s } = await linkedFixture();
    await expect(s.ranges.setPayout(owner, 27641, 0.02)).rejects.toMatchObject({ code: 'INVALID_PAYOUT' });
    const r = await s.ranges.setPayout(owner, 27641, 0.008);
    expect(r).toMatchObject({ customPayout: 0.008, effectivePayout: 0.008 });
    const reset = await s.ranges.setPayout(owner, 27641, null);
    expect(reset).toMatchObject({ customPayout: null, effectivePayout: 0.007 });
  });

  it('disabled ranges disappear from the user list but stay visible to admins', async () => {
    const { s } = await linkedFixture();
    await s.ranges.setEnabled(owner, 27641, false);
    expect((await s.ranges.listForUsers()).map((r) => r.id)).toEqual([15817]);
    expect((await s.ranges.listForAdmin(owner)).map((r) => r.id).sort()).toEqual([15817, 27641]);
  });
});

describe('dashboard', () => {
  it('reflects live settings and counts', async () => {
    const { s } = await linkedFixture();
    await s.groups.approve(owner, -100123, 'TechBlaze Number Panel');
    await s.clients.setNumberLimit(owner, 1001, 60);
    expect(await s.dashboard.get(owner)).toMatchObject({
      botEnabled: true,
      ownerId: OWNER_ID,
      admins: 1,
      groups: 1,
      linkedUsers: 2,
      numbersPerAdd: 40,
      numberOverrides: 1,
      otpGate: 20,
      defaultPayout: 0.007,
    });
  });
});

describe('input validation', () => {
  it('parses payouts', () => {
    expect(parsePayout('0.007')).toBe(0.007);
    expect(parsePayout(' 0,01 ')).toBe(0.01);
    for (const bad of ['abc', '-1', '0', '0.00001', '2', '1e-3', '']) expect(() => parsePayout(bad)).toThrow();
  });

  it('parses number limits and OTP gates', () => {
    expect(parseNumberLimit('40')).toBe(40);
    expect(() => parseNumberLimit('0')).toThrow();
    expect(() => parseNumberLimit('501')).toThrow();
    expect(() => parseNumberLimit('4.5')).toThrow();
    expect(parseOtpGate('30')).toBe(30);
    for (const bad of ['0', '-3', '2.5', 'abc', '', '1001']) expect(() => parseOtpGate(bad)).toThrow();
  });
});
