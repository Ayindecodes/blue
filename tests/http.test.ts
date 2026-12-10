import { describe, expect, it } from 'vitest';
import { buildHttpServer } from '../src/http/server.js';
import { silentLogger } from '../src/lib/logger.js';
import { PanelClock } from '../src/panel/time.js';
import { linkedFixture } from './helpers/setup.js';

const SECRET = 'a'.repeat(32);

async function server() {
  const env = await linkedFixture();
  const app = buildHttpServer({ port: 0, services: env.s, logger: silentLogger, clock: new PanelClock(0), webhookSecret: SECRET, agentId: 78772 });
  return { ...env, app };
}

const payload = (num: string, client: number, datetime: string, agent = 78772) => ({
  clientId: agent,
  data: { datetime, rid: '27641', num, cli: 'WhatsApp', client: String(client), currency: '1', inpayout: '0.01', clpayout: '0.007', sms: 'Your code is 123456' },
});

describe('SMS webhook', () => {
  it('rejects a wrong secret with 404', async () => {
    const { app } = await server();
    const res = await app.inject({ method: 'POST', url: '/hooks/sms/wrong', payload: payload('1', 82849, '2026-10-07 20:00:00') });
    expect(res.statusCode).toBe(404);
  });

  it('records SMS for a client, de-duplicates retries and ignores other agents / unallocated numbers', async () => {
    const { app, s, emma } = await server();
    const { allocation } = await s.allocations.allocate(emma, 27641, 'm1');
    const at = new Date(Date.now() + 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const send = (body: unknown) => app.inject({ method: 'POST', url: `/hooks/sms/${SECRET}`, payload: body as object });

    expect((await send(payload(allocation.numbers[0]!, 82849, at))).json()).toEqual({ ok: true, recorded: 1, forwarded: 0 });
    expect((await send(payload(allocation.numbers[0]!, 82849, at))).json()).toEqual({ ok: true, recorded: 0, forwarded: 0 }); // retry
    expect((await send(payload(allocation.numbers[1]!, 82849, at, 11111))).json()).toEqual({ ok: true, recorded: 0, forwarded: 0 }); // other agent
    expect((await send(payload(allocation.numbers[2]!, 0, at))).json()).toEqual({ ok: true, recorded: 0, forwarded: 0 }); // unallocated

    expect(await s.store.sms.countForNumbers(82849, allocation.numbers, allocation.completedAt!)).toBe(1);
  });

  it('webhook SMS satisfy the OTP gate without any CDR call', async () => {
    const { app, s, emma, gw } = await server();
    const { allocation } = await s.allocations.allocate(emma, 27641, 'm1');
    const at = new Date(Date.now() + 60_000).toISOString().slice(0, 19).replace('T', ' ');
    for (let i = 0; i < 20; i++) {
      await app.inject({ method: 'POST', url: `/hooks/sms/${SECRET}`, payload: payload(allocation.numbers[i]!, 82849, at) });
    }
    const before = gw.cdrCalls;
    await expect(s.allocations.allocate(emma, 27641, 'm2')).resolves.toMatchObject({ duplicate: false });
    expect(gw.cdrCalls).toBe(before);
  });

  it('health endpoint reports mode and status', async () => {
    const { app } = await server();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.json()).toEqual({
      ok: true,
      service: 'blue-sms-bot',
      instance: null,
      mode: 'live',
      botEnabled: true,
      ownerClaimed: true,
      panel: null,
      otpForwarder: false,
    });
  });
});
