/**
 * In-memory dry-run against live Blue SMS credentials (never allocates).
 *
 *   PANEL_USER=... PANEL_PASS=... TEMP_NUMBERS_API_TOKEN=... npx tsx scripts/service-dry-run.ts
 */
import { createServices, initialiseServices } from '../src/domain/services.js';
import { MemoryCoordination } from '../src/infra/coordination.js';
import { createLogger } from '../src/lib/logger.js';
import { BlueSmsAgentApi } from '../src/panel/agentApi.js';
import { PanelGateway } from '../src/panel/gateway.js';
import { BlueSmsWebApi } from '../src/panel/webApi.js';
import { BlueSmsWebAuth } from '../src/panel/webAuth.js';
import { createMemoryStore } from '../src/store/memory/memoryStore.js';

const logger = createLogger('info');
const site = (process.env.TEMP_NUMBERS_BASE_URL ?? 'https://blue-sms.net').replace(/\/$/, '');
const apiBase = (process.env.BLUE_SMS_API_BASE_URL ?? 'https://api.blue-sms.net').replace(/\/$/, '');
const agentApiBase = (process.env.BLUE_SMS_AGENT_API_BASE_URL ?? 'https://agent-api.blue-sms.net').replace(/\/$/, '');
const username = process.env.PANEL_USER ?? process.env.TEMP_NUMBERS_AGENT_USERNAME ?? '';
const password = process.env.PANEL_PASS ?? process.env.TEMP_NUMBERS_AGENT_PASSWORD ?? '';
const token = process.env.TEMP_NUMBERS_API_TOKEN;

if (!username || !password) {
  console.error('Need PANEL_USER / PANEL_PASS');
  process.exit(2);
}

const webAuth = new BlueSmsWebAuth({ apiBaseUrl: apiBase, siteOrigin: site, logger });
const webApi = new BlueSmsWebApi(webAuth, { apiBaseUrl: apiBase, siteOrigin: site, username, password, logger });
const agentApi = token ? new BlueSmsAgentApi({ baseUrl: agentApiBase, token, logger }) : null;
const gateway = new PanelGateway(agentApi, webApi, webAuth, { username, password }, logger);

const services = createServices({
  store: createMemoryStore(),
  coord: new MemoryCoordination(),
  gateway,
  logger,
  config: {
    ownerTelegramId: 1,
    mode: 'dry_run',
    payterm: process.env.TEMP_NUMBERS_PAYTERM ?? '7/1',
    defaults: { botEnabled: true, numbersPerAdd: 40, otpGate: 0, defaultPayout: 0.008 },
  },
});
await initialiseServices(services);

const ranges = await services.ranges.listForUsers();
const clients = await gateway.listClients();
console.log(
  JSON.stringify(
    {
      mode: 'dry_run',
      ranges: ranges.slice(0, 10).map((r) => ({ id: r.id, name: r.name, available: r.available, payout: r.effectivePayout })),
      clients: clients.length,
      agentApi: Boolean(agentApi),
    },
    null,
    2,
  ),
);
