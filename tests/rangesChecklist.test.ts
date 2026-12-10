import { describe, expect, it } from 'vitest';
import { GROUP, Harness } from './helpers/telegramHarness.js';
import { actor, OWNER_ID, setup } from './helpers/setup.js';

const ADMIN = { id: OWNER_ID, username: 'owner' };
const EMMA = { id: 1001, username: 'emma' };

async function world() {
  const env = await setup();
  env.gw.addClient(82849, 'Emmanuelle', 'pw');
  env.gw.addRange(15817, 'Nigeria-Smile-KM-10', 50, 0.022, '234');
  env.gw.addRange(15818, 'Nigeria-Smile-KM-11', 30, 0.022, '234');
  env.gw.addRange(27641, 'Venezuela-Mov-50-16sep26-4', 20, 0.01);
  await env.s.accounts.linkWithCredentials(actor(EMMA.id, 'emma'), 'Emmanuelle', 'pw');
  await env.s.groups.approve(actor(OWNER_ID), GROUP.id, GROUP.title);
  const h = new Harness(env.s);
  const click = (data: string) => h.click(ADMIN, 'private', 1, data);
  const userRanges = async () => (await env.s.ranges.listForUsers()).map((r) => r.name);
  return { ...env, h, click, userRanges };
}

describe('📱 Ranges checklist', () => {
  it('shows every range with a tick box, a details button, and the shown count', async () => {
    const { click, h } = await world();
    await click('ad:rg:0');
    const labels = h.lastButtons().map((b) => b.text);
    expect(labels).toContain('✅ Nigeria-Smile-KM-10 (50)');
    expect(labels).toContain('✅ Venezuela-Mov-50-16sep26-4 (20)');
    expect(labels.filter((l) => l === '⚙️')).toHaveLength(3);
    expect(labels).toEqual(expect.arrayContaining(['✅ Show all', '⬜ Hide all', '🔄 Refresh']));
    expect(h.lastText()).toContain('Shown to clients: <b>3</b> of 3');
  });

  it('tapping a range hides it from clients, tapping again shows it', async () => {
    const { click, h, userRanges } = await world();
    await click('ad:rt:27641:0');
    expect(h.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)?.payload.text).toBe(
      '⬜ Venezuela-Mov-50-16sep26-4 is now hidden from clients',
    );
    expect(h.lastButtons().map((b) => b.text)).toContain('⬜ Venezuela-Mov-50-16sep26-4 (20)');
    expect(h.lastText()).toContain('Shown to clients: <b>2</b> of 3');
    expect(await userRanges()).toEqual(['Nigeria-Smile-KM-10', 'Nigeria-Smile-KM-11']);

    await click('ad:rt:27641:0');
    expect(await userRanges()).toContain('Venezuela-Mov-50-16sep26-4');
  });

  it("a hidden range disappears from the worker's /add menu", async () => {
    const { click, h } = await world();
    await click('ad:rt:15818:0');
    await h.send(EMMA, GROUP, '/add@nmbpwrkbot');
    const menu = h.lastButtons().map((b) => b.text);
    expect(menu).toContain('Nigeria-Smile-KM-10');
    expect(menu).not.toContain('Nigeria-Smile-KM-11');
  });

  it('Hide all asks for confirmation; Cancel changes nothing; Confirm hides everything', async () => {
    const { click, h, userRanges } = await world();
    await click('ad:rall:off:0');
    expect(h.lastText()).toContain('Hide all ranges from clients?');
    expect(await userRanges()).toHaveLength(3);
    await click('ad:rg:0'); // ❌ Cancel
    expect(await userRanges()).toHaveLength(3);
    await click('ad:rall:off!:0'); // ✅ Confirm
    expect(await userRanges()).toEqual([]);
    expect(h.lastText()).toContain('Shown to clients: <b>0</b> of 3');
  });

  it('Show all ticks every range again', async () => {
    const { click, userRanges } = await world();
    await click('ad:rall:off!:0');
    await click('ad:rt:15817:0');
    await click('ad:rall:on:0');
    expect(await userRanges()).toHaveLength(3);
  });

  it('⚙️ still opens the range details (payout, stock)', async () => {
    const { click, h } = await world();
    await click('ad:r:15817');
    expect(h.lastText()).toContain('<code>Nigeria-Smile-KM-10</code>');
    expect(h.lastButtons().map((b) => b.text)).toContain('💰 Change Payout');
  });

  it('keeps the page you were on when ticking', async () => {
    const { gw, click, h } = await world();
    for (let i = 0; i < 12; i++) gw.addRange(40000 + i, `Extra-${String(i).padStart(2, '0')}`, 5);
    await click('ad:rg:1');
    const onPage2 = h.lastButtons().find((b) => b.text.startsWith('✅ Venezuela'))!;
    await click(onPage2.callback_data!);
    expect(h.lastButtons().map((b) => b.text)).toContain('2/2');
  });

  it('non-admins cannot tick ranges', async () => {
    const { h, userRanges } = await world();
    for (const data of ['ad:rt:27641:0', 'ad:rall:off!:0']) await h.click({ id: 6666 }, 'private', 1, data);
    expect(await userRanges()).toHaveLength(3);
  });
});
