import { MemoryCoordination } from '../../src/infra/coordination.js';
import { silentLogger } from '../../src/lib/logger.js';
import type { Actor } from '../../src/domain/actor.js';
import { createServices, initialiseServices, type Services } from '../../src/domain/services.js';
import { createMemoryStore } from '../../src/store/memory/memoryStore.js';
import { FakeGateway } from './fakeGateway.js';

export const OWNER_ID = 7648364004;

export const actor = (id: number, username: string | null = null): Actor => ({ id, username, displayName: username });
export const owner = actor(OWNER_ID, 'owner');

export interface TestEnv {
  gw: FakeGateway;
  s: Services;
}

export async function setup(opts: { mode?: 'live' | 'dry_run'; botEnabled?: boolean } = {}): Promise<TestEnv> {
  const gw = new FakeGateway();
  const s = createServices({
    store: createMemoryStore(),
    coord: new MemoryCoordination(),
    gateway: gw,
    logger: silentLogger,
    config: {
      ownerTelegramId: OWNER_ID,
      mode: opts.mode ?? 'live',
      payterm: '7/1',
      defaults: { botEnabled: opts.botEnabled ?? true, numbersPerAdd: 40, otpGate: 20, defaultPayout: 0.007 },
    },
  });
  await initialiseServices(s);
  return { gw, s };
}

/** Standard fixture: client Emmanuelle (82849) linked to Telegram user 1001, two ranges with stock. */
export async function linkedFixture(opts: Parameters<typeof setup>[0] = {}) {
  const env = await setup(opts);
  env.gw.addClient(82849, 'Emmanuelle', 'pw-emma');
  env.gw.addClient(82612, 'Brutally', 'pw-brut');
  env.gw.addRange(27641, 'Venezuela-Mov-50-16sep26-4', 100);
  env.gw.addRange(15817, 'Nigeria-Smile-KM-10', 30, 0.022, '234');
  const emma = actor(1001, 'emma');
  const brut = actor(1002, 'brut');
  await env.s.accounts.linkWithCredentials(emma, 'Emmanuelle', 'pw-emma');
  await env.s.accounts.linkWithCredentials(brut, 'Brutally', 'pw-brut');
  return { ...env, emma, brut };
}
