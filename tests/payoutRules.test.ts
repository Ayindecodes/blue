import { describe, expect, it } from 'vitest';
import { Harness } from './helpers/telegramHarness.js';
import { actor, linkedFixture, owner, OWNER_ID } from './helpers/setup.js';

/** Owner's instruction (2026-10-20): your 0.01 → client 0.007; your 0.018 → 0.01; your 0.022 → 0.01. */
async function world() {
  const env = await linkedFixture();
  env.gw.addRange(26544, 'burundi-Ecno-HM-MIX-03Oct25-1', 50, 0.022);
  env.gw.addRange(30001, 'Some-0.018-Range', 50, 0.018);
  env.gw.addRange(28062, 'Cambodia-Global-MT-18Oct26-Mix-2', 50, 0.01);
  env.gw.addRange(30002, 'Some-0.012-Range', 50, 0.012); // no rule → default
  await env.s.settings.setDefaultPayout(owner, 0.01);
  for (const [a, c] of [[0.01, 0.007], [0.018, 0.01], [0.022, 0.01]] as const) await env.s.ranges.setPayoutRule(owner, a, c);
  const payout = async (id: number) => {
    const r = await env.s.ranges.getForAdmin(owner, id);
    return [r.effectivePayout, r.payoutSource];
  };
  return { ...env, payout };
}

describe('payout rules (by the agent payout)', () => {
  it('applies the owner rules: 0.01 → 0.007, 0.018 → 0.01, 0.022 → 0.01; others use the default', async () => {
    const { payout } = await world();
    expect(await payout(28062)).toEqual([0.007, 'rule']); // pays you 0.01
    expect(await payout(30001)).toEqual([0.01, 'rule']); // pays you 0.018
    expect(await payout(26544)).toEqual([0.01, 'rule']); // pays you 0.022
    expect(await payout(15817)).toEqual([0.01, 'rule']); // Nigeria KM-10 pays you 0.022
    expect(await payout(30002)).toEqual([0.01, 'default']); // 0.012: no rule
  });

  it('allocations use the rule payout', async () => {
    const { s, gw, emma } = await world();
    await s.allocations.allocate(emma, 28062, 'm1');
    expect(gw.allocateCalls.at(-1)?.payout).toBe(0.007);
  });

  it("a range's own payout still wins over the rule (exceptions)", async () => {
    const { s, payout } = await world();
    await s.ranges.setPayout(owner, 28062, 0.008);
    expect(await payout(28062)).toEqual([0.008, 'custom']);
    await s.ranges.setPayout(owner, 28062, null);
    expect(await payout(28062)).toEqual([0.007, 'rule']);
  });

  it('rules also cover ranges added later', async () => {
    const { gw, payout } = await world();
    gw.addRange(40000, 'Brand-New-Range', 10, 0.022);
    expect(await payout(40000)).toEqual([0.01, 'rule']);
  });

  it('"Set payout for all" changes the default but ranges with a rule keep their rule', async () => {
    const { s, payout } = await world();
    await s.ranges.setPayoutForAll(owner, 0.008);
    expect(await payout(28062)).toEqual([0.007, 'rule']);
    expect(await payout(30002)).toEqual([0.008, 'default']);
  });

  it('a rule cannot pay clients more than you are paid; adding the same payout again replaces the rule', async () => {
    const { s } = await world();
    await expect(s.ranges.setPayoutRule(owner, 0.01, 0.02)).rejects.toMatchObject({ code: 'INVALID_PAYOUT' });
    await s.ranges.setPayoutRule(owner, 0.01, 0.006);
    expect(await s.ranges.listPayoutRules(owner)).toEqual([
      { agentPayout: 0.01, clientPayout: 0.006 },
      { agentPayout: 0.018, clientPayout: 0.01 },
      { agentPayout: 0.022, clientPayout: 0.01 },
    ]);
  });

  it('only admins can see or change rules, and changes are audited', async () => {
    const { s } = await world();
    const stranger = actor(6666);
    await expect(s.ranges.setPayoutRule(stranger, 0.01, 0.005)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(s.ranges.removePayoutRule(stranger, 0.01)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const { items } = await s.audit.list(0, 3);
    expect(items[0]).toMatchObject({ action: 'payout.rule', target: 'your payout 0.022', after: 0.01 });
  });
});

describe('📐 Payout rules screen', () => {
  it('lists rules with how many ranges each covers, and adds/removes rules', async () => {
    const env = await world();
    const h = new Harness(env.s);
    const click = (d: string) => h.click({ id: OWNER_ID }, 'private', 1, d);

    await click('ad:pay');
    expect(h.lastText()).toContain('• your 0.01 → client 0.007');
    await click('ad:pay:rules');
    expect(h.lastText()).toContain('• your 0.022 → client 0.01  <i>(2 ranges)</i>'); // Nigeria KM-10, burundi
    expect(h.lastText()).toContain('• your 0.018 → client 0.01  <i>(1 range)</i>');
    expect(h.lastText()).toContain('• your 0.01 → client 0.007  <i>(2 ranges)</i>'); // Venezuela, Cambodia
    expect(h.lastButtons().map((b) => b.text)).toContain('🗑 Remove your 0.018 → client 0.01');

    await click('ad:pay:rule:add');
    await h.send({ id: OWNER_ID }, 'private', 'nonsense');
    expect(h.lastText()).toContain('Invalid rule');
    await h.send({ id: OWNER_ID }, 'private', '0.014 0.009');
    expect(h.texts().some((t) => t.includes('Ranges that pay you <b>0.014</b> now pay clients <b>0.009</b>'))).toBe(true);
    expect((await env.s.ranges.listPayoutRules(owner)).map((r) => r.agentPayout)).toContain(0.014);

    await click('ad:pay:rule:rm:0.014');
    expect((await env.s.ranges.listPayoutRules(owner)).map((r) => r.agentPayout)).not.toContain(0.014);
  });

  it('the range details say where the payout comes from', async () => {
    const env = await world();
    const h = new Harness(env.s);
    await h.click({ id: OWNER_ID }, 'private', 1, 'ad:r:28062');
    expect(h.lastText()).toContain('Payout:\n0.007 (payout rule)');
  });
});

describe('older saved range names', () => {
  it('a payout saved under a misread "- Name" still applies to that range', async () => {
    const env = await linkedFixture();
    env.gw.addRange(28061, 'Cambodia-Global-MT-18Oct26-Mix-1', 10, 0.01);
    await env.s.store.ranges.upsert('- Cambodia-Global-MT-18Oct26-Mix-1', { payout: 0.007 });
    const r = await env.s.ranges.getForAdmin(owner, 28061);
    expect([r.effectivePayout, r.payoutSource]).toEqual([0.007, 'custom']);
  });
});
