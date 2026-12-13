import { describe, expect, it } from 'vitest';
import { INVALID_OTP_LIMIT_TEXT, INVALID_PAYOUT_TEXT } from '../src/telegram/admin/payoutOtpViews.js';
import { Harness } from './helpers/telegramHarness.js';
import { actor, owner, OWNER_ID, setup } from './helpers/setup.js';

const ADMIN = { id: OWNER_ID, username: 'owner' };
const VEN = 27641;
const NIG = 15817;

async function world() {
  const env = await setup();
  env.gw.addClient(82849, 'Emmanuelle', 'pw');
  env.gw.addClient(82612, 'Brutally', 'pw');
  env.gw.addClient(83676, 'Bernard', 'pw'); // a real panel client that never linked Telegram
  env.gw.addRange(VEN, 'Venezuela-Mov-50-16sep26-4', 300, 0.01);
  env.gw.addRange(NIG, 'Nigeria-Smile-KM-10', 300, 0.022, '234');
  const emma = actor(1001, 'emma');
  const brut = actor(1002, 'brut');
  await env.s.accounts.linkWithCredentials(emma, 'Emmanuelle', 'pw');
  await env.s.accounts.linkWithCredentials(brut, 'Brutally', 'pw');
  const h = new Harness(env.s);
  const click = (data: string) => h.click(ADMIN, 'private', 1, data);
  const type = (text: string) => h.send(ADMIN, 'private', text);
  const buttons = () => h.lastButtons().map((b) => b.text);
  const range = async (id: number) => (await env.s.ranges.getForAdmin(owner, id));
  return { ...env, h, emma, brut, click, type, buttons, range };
}

describe('💰 Payout menu', () => {
  it('opens a menu (does not ask for an amount) showing the real default payout and exactly three options', async () => {
    const { click, h, buttons, s } = await world();
    await click('ad:pay');
    expect(h.lastText()).toBe('💰 <b>PAYOUT</b>\n\nDefault payout: <b>0.007</b>\n\nSet one amount for every uploaded range\nor choose a specific range.');
    expect(buttons()).toEqual(['🌐 Set payout for all', '📋 Set payout for a range', '📐 Payout rules', '« Back']);
    expect((await s.store.ranges.list()).length).toBe(0);
    // dynamic, not hardcoded
    await s.store.settings.update({ defaultPayout: 0.009 });
    await click('ad:pay');
    expect(h.lastText()).toContain('Default payout: <b>0.009</b>');
  });

  it('sets the payout for all ranges: default changes, every range uses it, the menu shows it', async () => {
    const { click, type, h, s, range } = await world();
    await s.ranges.setPayout(owner, NIG, 0.02); // one range had its own payout
    await click('ad:pay:all');
    expect(h.lastText()).toContain('Set payout for all uploaded ranges.');
    expect(h.lastText()).toContain('Current default payout: <b>0.007</b>');
    expect(h.lastText()).toContain('Send the new payout amount.\nExample: 0.007');

    await type('0.006');
    expect(h.lastText()).toContain('✅ <b>Default payout updated successfully.</b>\n\nNew payout: <b>0.006</b>');
    expect((await s.settings.get()).defaultPayout).toBe(0.006);
    expect((await range(VEN)).effectivePayout).toBe(0.006);
    expect((await range(NIG)).effectivePayout).toBe(0.006);
    expect((await range(NIG)).customPayout).toBeNull();

    await click('ad:pay');
    expect(h.lastText()).toContain('Default payout: <b>0.006</b>');
  });

  it('refuses a payout for all that exceeds the agent payout of some range, and changes nothing', async () => {
    const { click, type, h, s } = await world();
    await click('ad:pay:all');
    await type('0.015'); // above Venezuela's agent payout 0.01
    expect(h.lastText()).toContain('Payout cannot exceed your own payout');
    expect(h.lastText()).toContain('Venezuela-Mov-50-16sep26-4 (0.01)');
    expect((await s.settings.get()).defaultPayout).toBe(0.007);
  });

  it('changes only the selected range', async () => {
    const { click, type, h, s, buttons, range } = await world();
    await click('ad:pay:rg:0');
    expect(h.lastText()).toBe('Select a range to change its payout:');
    expect(buttons()).toEqual(['Nigeria-Smile-KM-10', 'Venezuela-Mov-50-16sep26-4', '« Back']);

    await click(`ad:pay:r:${VEN}`);
    expect(h.lastText()).toContain('Selected range:\n\n<code>Venezuela-Mov-50-16sep26-4</code>\n\nCurrent payout: <b>0.007</b>');
    expect(h.lastText()).toContain('Send the new payout amount.\nExample: 0.007');

    await type('0.008');
    expect(h.lastText()).toBe('✅ <b>Range payout updated.</b>\n\nRange:\n<code>Venezuela-Mov-50-16sep26-4</code>\n\nNew payout:\n<b>0.008</b>');
    expect((await range(VEN)).effectivePayout).toBe(0.008);
    expect((await range(NIG)).effectivePayout).toBe(0.007); // untouched
    expect((await s.settings.get()).defaultPayout).toBe(0.007); // untouched
  });

  it('paginates long range lists', async () => {
    const { click, gw, buttons } = await world();
    for (let i = 0; i < 15; i++) gw.addRange(40000 + i, `Extra-${String(i).padStart(2, '0')}`, 1);
    await click('ad:pay:rg:0');
    expect(buttons()).toContain('1/2');
    await click('ad:pay:rg:1');
    expect(buttons()).toContain('2/2');
  });

  it('rejects invalid payouts and stays on the same step so the admin can retry', async () => {
    const { click, type, h, s, range } = await world();
    await click(`ad:pay:r:${VEN}`);
    for (const bad of ['abc', '   ', '-1', '0', '0.00001', '1.5', '0.0.1']) {
      await type(bad);
      expect(h.lastText()).toBe(INVALID_PAYOUT_TEXT);
    }
    expect((await range(VEN)).customPayout).toBeNull();
    await type('0,009'); // comma decimal accepted
    expect((await range(VEN)).effectivePayout).toBe(0.009);

    await click('ad:pay:all');
    await type('nope');
    expect(h.lastText()).toBe(INVALID_PAYOUT_TEXT);
    expect((await s.settings.get()).defaultPayout).toBe(0.007);
  });

  it('a range payout above the agent payout is refused', async () => {
    const { click, type, h, range } = await world();
    await click(`ad:pay:r:${VEN}`);
    await type('0.02');
    expect(h.lastText()).toContain('cannot exceed your own payout for this range (0.01)');
    expect((await range(VEN)).customPayout).toBeNull();
  });

  it('Back buttons return to the previous admin menu (not /start)', async () => {
    const { click, h } = await world();
    await click('ad:pay');
    await click('ad:home'); // « Back on the Payout menu
    expect(h.lastText()).toContain('📊 <b>Blue SMS Admin Panel</b>');
    await click('ad:pay:rg:0');
    await click('ad:pay'); // « Back on the range list
    expect(h.lastText()).toContain('💰 <b>PAYOUT</b>');
    expect(h.calls.some((c) => c.method === 'sendMessage' && String(c.payload.text).includes('Welcome'))).toBe(false);
  });

  it('cancelling an input leaves nothing waiting: a later number is not applied', async () => {
    const { click, type, s } = await world();
    await click('ad:pay:all');
    await click('ad:pay'); // ❌ Cancel → Payout menu
    await type('0.005');
    expect((await s.settings.get()).defaultPayout).toBe(0.007);
  });

  it('a typed value only ever goes to the operation that asked for it', async () => {
    const { click, type, s, range } = await world();
    await click(`ad:pay:r:${VEN}`); // asked for a range payout...
    await click('ad:otp:set'); // ...then switched to OTP limit
    await type('25');
    expect((await s.settings.get()).otpGate).toBe(25);
    expect((await range(VEN)).customPayout).toBeNull();
  });
});

describe('🔐 OTP Limit menu', () => {
  it('opens a menu showing the real limit and exactly the four options', async () => {
    const { click, h, buttons, s } = await world();
    await click('ad:otp');
    expect(h.lastText()).toBe('🔐 <b>OTP LIMIT</b>\n\nCurrent OTP limit: <b>20</b>\n\nSet the gate or unlock the next add for\nall/one client.');
    expect(buttons()).toEqual(['⚙️ Set OTP Limit', '🌐 Remove OTP Limit for all', '👤 Remove OTP Limit for a client', '« Back']);
    await s.store.settings.update({ otpGate: 12 });
    await click('ad:otp');
    expect(h.lastText()).toContain('Current OTP limit: <b>12</b>');
  });

  it('sets the global OTP limit', async () => {
    const { click, type, h, s } = await world();
    await click('ad:otp:set');
    expect(h.lastText()).toBe('Current OTP limit: <b>20</b>\n\nSend the new OTP limit.\n\nExample:\n20');
    await type('30');
    expect(h.lastText()).toBe('✅ <b>OTP limit updated.</b>\n\nNew OTP limit: <b>30</b>');
    expect((await s.settings.get()).otpGate).toBe(30);
    await click('ad:otp');
    expect(h.lastText()).toContain('Current OTP limit: <b>30</b>');
  });

  it('the new limit is what blocks clients', async () => {
    const { click, type, s, emma, gw } = await world();
    const { allocation } = await s.allocations.allocate(emma, VEN, 'a');
    for (let i = 0; i < 25; i++) gw.receiveSms(allocation.numbers[i]!, new Date(Date.now() + 1000));
    await click('ad:otp:set');
    await type('30');
    await expect(s.allocations.allocate(emma, VEN, 'b')).rejects.toMatchObject({ code: 'OTP_RESTRICTED', details: { count: 25, gate: 30 } });
  });

  it('rejects invalid OTP limits and keeps waiting for a valid one', async () => {
    const { click, type, h, s } = await world();
    await click('ad:otp:set');
    for (const bad of ['0', '-5', '2.5', 'abc', '   ', '1001']) {
      await type(bad);
      expect(h.lastText()).toBe(INVALID_OTP_LIMIT_TEXT);
    }
    expect((await s.settings.get()).otpGate).toBe(20);
    await type('25');
    expect((await s.settings.get()).otpGate).toBe(25);
  });

  it('remove for all asks for confirmation; cancel changes nothing and returns to the OTP menu', async () => {
    const { click, h, buttons, s } = await world();
    await click('ad:otp:all');
    expect(h.lastText()).toContain('⚠️ <b>Remove the OTP limit for ALL clients?</b>');
    expect(h.lastText()).toContain('Are you sure?');
    expect(buttons()).toEqual(['✅ Confirm', '❌ Cancel']);
    await click('ad:otp'); // ❌ Cancel
    expect(h.lastText()).toContain('🔐 <b>OTP LIMIT</b>');
    expect((await s.settings.get()).otpUnlockAllAt).toBeNull();
    // the old Confirm button is now stale
    await click('ad:otp:all:ok');
    expect((await s.settings.get()).otpUnlockAllAt).toBeNull();
    expect(h.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)?.payload.text).toContain('expired');
  });

  it('remove for all unlocks the next add for every client once, then the normal gate applies again', async () => {
    const { click, h, s, emma, brut } = await world();
    await s.allocations.allocate(emma, VEN, 'e1');
    await s.allocations.allocate(brut, VEN, 'b1');
    await expect(s.allocations.allocate(emma, VEN, 'e2')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
    await expect(s.allocations.allocate(brut, VEN, 'b2')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });

    await click('ad:otp:all');
    await click('ad:otp:all:ok');
    expect(h.lastText()).toContain('✅ <b>OTP limit removed for all clients.</b>');
    expect((await s.settings.get()).otpUnlockAllAt).not.toBeNull();
    expect((await s.settings.get()).otpGate).toBe(20); // the global limit itself is unchanged

    await new Promise((r) => setTimeout(r, 5)); // next batches complete after the unlock moment
    await expect(s.allocations.allocate(emma, VEN, 'e3')).resolves.toMatchObject({ duplicate: false });
    await expect(s.allocations.allocate(brut, VEN, 'b3')).resolves.toMatchObject({ duplicate: false });
    await expect(s.allocations.allocate(emma, VEN, 'e4')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
    await expect(s.allocations.allocate(brut, VEN, 'b4')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
  });

  it('remove for one client: lists real panel clients, confirms, unlocks only that client', async () => {
    const { click, h, buttons, s, emma, brut } = await world();
    await s.allocations.allocate(emma, VEN, 'e1');
    await s.allocations.allocate(brut, VEN, 'b1');

    await click('ad:otp:cl:0');
    expect(h.lastText()).toContain('Select a client to remove the OTP limit:');
    expect(buttons()).toEqual(['👤 Bernard', '👤 Brutally', '👤 Emmanuelle', '« Back']);

    await click('ad:otp:c:82849');
    expect(h.lastText()).toBe('Client:\n<b>Emmanuelle</b>\n\nCurrent OTP status:\n🔒 Limited (0/20 SMS)\n\nRemove the OTP limit for this client?');
    expect(buttons()).toEqual(['✅ Confirm', '❌ Cancel']);
    await click('ad:otp:c:82849:ok');
    expect(h.lastText()).toContain('✅ <b>OTP limit removed for Emmanuelle.</b>');
    expect(h.lastText()).toContain('The client can now request the next add without\nthe normal OTP gate.');

    expect((await s.store.overrides.get(82849))?.otpOverride).toBe('once');
    expect(await s.store.overrides.get(82612)).toBeNull();
    expect((await s.settings.get()).otpGate).toBe(20);
    expect((await s.settings.get()).otpUnlockAllAt).toBeNull();

    await expect(s.allocations.allocate(emma, VEN, 'e2')).resolves.toMatchObject({ duplicate: false });
    await expect(s.allocations.allocate(brut, VEN, 'b2')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
    await expect(s.allocations.allocate(emma, VEN, 'e3')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
  });

  it('works for a panel client who has not linked Telegram yet', async () => {
    const { click, s } = await world();
    await click('ad:otp:cl:0');
    await click('ad:otp:c:83676');
    await click('ad:otp:c:83676:ok');
    expect((await s.store.overrides.get(83676))?.otpOverride).toBe('once');
  });

  it('the client list can be searched by typing a username', async () => {
    const { click, type, h, buttons } = await world();
    await click('ad:otp:cl:0');
    await type('emma');
    expect(h.lastText()).toContain('Clients matching <b>emma</b>:');
    expect(buttons()).toEqual(['👤 Emmanuelle', '✖️ Clear search', '« Back']);
    await click('ad:otp:cl:0:x');
    expect(buttons()).toContain('👤 Bernard');
  });

  it('cancel on the client confirmation returns to the list and changes nothing', async () => {
    const { click, h, s } = await world();
    await click('ad:otp:cl:0');
    await click('ad:otp:c:82849');
    await click('ad:otp:cl:back'); // ❌ Cancel
    expect(h.lastText()).toContain('Select a client to remove the OTP limit:');
    expect(await s.store.overrides.get(82849)).toBeNull();
  });

  it('a confirm button for a different client than the one being confirmed is refused', async () => {
    const { click, s } = await world();
    await click('ad:otp:cl:0');
    await click('ad:otp:c:82849');
    await click('ad:otp:c:82612:ok'); // forged / stale
    expect(await s.store.overrides.get(82612)).toBeNull();
    expect(await s.store.overrides.get(82849)).toBeNull();
  });

  it('Back returns to the admin panel; the OTP menu is reachable from submenus', async () => {
    const { click, h } = await world();
    await click('ad:otp:cl:0');
    await click('ad:otp'); // « Back on the client list
    expect(h.lastText()).toContain('🔐 <b>OTP LIMIT</b>');
    await click('ad:home'); // « Back on the OTP menu
    expect(h.lastText()).toContain('📊 <b>Blue SMS Admin Panel</b>');
  });

  it('non-admins cannot use any of these operations', async () => {
    const { h, s } = await world();
    const mallory = { id: 6666, username: 'mallory' };
    for (const data of ['ad:pay', 'ad:pay:all', 'ad:otp:set', 'ad:otp:all', 'ad:otp:all:ok', 'ad:otp:c:82849:ok']) {
      await h.click(mallory, 'private', 1, data);
    }
    await h.send(mallory, 'private', '0.001');
    expect(await s.settings.get()).toMatchObject({ defaultPayout: 0.007, otpGate: 20, otpUnlockAllAt: null });
    expect(await s.store.overrides.get(82849)).toBeNull();
    await expect(s.settings.removeOtpLimitForAll(actor(6666))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(s.clients.removeOtpLimitForClient(actor(6666), 82849)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(s.ranges.setPayoutForAll(actor(6666), 0.001)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
