import { describe, expect, it } from 'vitest';
import { buildHttpServer } from '../src/http/server.js';
import { PanelMonitor } from '../src/infra/panelMonitor.js';
import { PanelError } from '../src/lib/errors.js';
import { silentLogger } from '../src/lib/logger.js';
import { PanelClock } from '../src/panel/time.js';
import { setup } from './helpers/setup.js';

const gatewayWith = (fail: () => PanelError | null) => ({
  async checkPanel() {
    const e = fail();
    if (e) throw e;
  },
});

describe('PanelMonitor', () => {
  it('reports ok, then a failure with when it started, then recovery', async () => {
    let failure: PanelError | null = null;
    const m = new PanelMonitor(gatewayWith(() => failure), silentLogger);
    expect(m.current.ok).toBeNull();
    expect(await m.checkNow()).toMatchObject({ ok: true, error: null, failingSince: null });

    failure = new PanelError('Agent credentials rejected by panel', 'auth');
    const first = await m.checkNow();
    expect(first).toMatchObject({ ok: false, error: 'login rejected (password changed or account blocked?)' });
    const second = await m.checkNow();
    expect(second.failingSince).toBe(first.failingSince); // the outage start is kept

    failure = null;
    expect(await m.checkNow()).toMatchObject({ ok: true, failingSince: null });
  });

  it('a login cooldown ("try after 1 minute") is not treated as an outage', async () => {
    let failure: PanelError | null = null;
    const m = new PanelMonitor(gatewayWith(() => failure), silentLogger);
    await m.checkNow();
    failure = new PanelError('Agent login throttled by panel', 'throttled');
    expect(await m.checkNow()).toMatchObject({ ok: true, error: 'login throttled by panel (retrying)' });
  });

  it('/health shows the panel status for the server watchdog', async () => {
    const { s } = await setup();
    const m = new PanelMonitor(gatewayWith(() => new PanelError('down', 'unavailable')), silentLogger);
    await m.checkNow();
    const app = buildHttpServer({ port: 0, services: s, logger: silentLogger, clock: new PanelClock(0), panelStatus: () => m.current });
    const body = (await app.inject({ method: 'GET', url: '/health' })).json();
    expect(body.panel).toMatchObject({ ok: false, error: 'down' });
  });
});
