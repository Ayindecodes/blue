import { describe, expect, it } from 'vitest';
import { silentLogger } from '../src/lib/logger.js';
import { PanelGateway } from '../src/panel/gateway.js';
import type { PanelClient, PanelNumber, RangeInfo, SmsRecord } from '../src/panel/types.js';
import { Harness } from './helpers/telegramHarness.js';
import { OWNER_ID, owner, setup } from './helpers/setup.js';

describe('new ranges reach clients', () => {
  it('a range named slightly differently in the range list and the stock still gets its stock', async () => {
    const { gw, s } = await setup();
    gw.addRange(28061, 'Cambodia-Global-MT-18Oct26-Mix-1', 25, 0.012);
    gw.ranges.find((r) => r.id === 28061)!.name = ' cambodia-global-MT-18oct26-mix-1 ';
    const view = (await s.ranges.listForUsers()).find((r) => r.id === 28061);
    expect(view?.available).toBe(25);
  });

  it('🔄 Refresh in Ranges reloads from the panel and shows newly added ranges', async () => {
    const { gw, s } = await setup();
    gw.addRange(15817, 'Nigeria-Smile-KM-10', 10, 0.022, '234');
    const h = new Harness(s);
    await h.click({ id: OWNER_ID }, 'private', 1, 'ad:rg:0');
    expect(h.lastButtons().map((b) => b.text)).not.toContain('✅ burundi-Ecno-HM-MIX-03Oct25-1 (40)');

    gw.addRange(26544, 'burundi-Ecno-HM-MIX-03Oct25-1', 40, 0.012);
    await h.click({ id: OWNER_ID }, 'private', 1, 'ad:rgr:0');
    expect(gw.refreshCalls).toBe(1);
    expect(h.lastButtons().map((b) => b.text)).toContain('✅ burundi-Ecno-HM-MIX-03Oct25-1 (40)');
    expect(h.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)?.payload.text).toBe('🔄 Reloaded from the panel: 2 ranges');
    expect((await s.ranges.listForUsers()).map((r) => r.name)).toContain('burundi-Ecno-HM-MIX-03Oct25-1');
  });

  it('only admins can force a reload', async () => {
    const { gw, s } = await setup();
    await expect(s.ranges.refreshFromPanel({ id: 6666, username: null, displayName: null })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(gw.refreshCalls).toBe(0);
    await s.ranges.refreshFromPanel(owner);
    expect(gw.refreshCalls).toBe(1);
  });
});

describe('PanelGateway caching', () => {
  it('keeps the range list briefly, and refresh() makes the next read go to the panel', async () => {
    let rangeReads = 0;
    const agentApi = {
      listRanges: async (): Promise<RangeInfo[]> => {
        rangeReads++;
        return [{ id: 1, name: 'R', prefix: '', freeCount: 1, agentPayouts: { '7/1': 0.01 } }];
      },
      listClients: async (): Promise<PanelClient[]> => [],
      firstAvailableNumbers: async (): Promise<PanelNumber[]> => [],
      listClientNumbers: async (): Promise<PanelNumber[]> => [],
      allocate: async () => ({ totalUpdated: 0 }),
      listMessages: async (): Promise<SmsRecord[]> => [],
    };
    const webApi = {
      listRanges: async () => [],
      listClients: async () => [],
      listMessages: async () => [],
    };
    const webAuth = {
      pingAgent: async () => undefined,
      verifyClientCredentials: async () => ({ ok: false as const, reason: 'invalid' as const }),
    };
    const gw = new PanelGateway(agentApi as never, webApi as never, webAuth as never, { username: 'a', password: 'b' }, silentLogger);
    await gw.listAgentRanges();
    await gw.listAgentRanges();
    await gw.listStock();
    await gw.listStock();
    expect(rangeReads).toBe(1);
    gw.refresh();
    await gw.listAgentRanges();
    await gw.listStock();
    expect(rangeReads).toBe(2);
  });
});
