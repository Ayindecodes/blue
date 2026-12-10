/**
 * Read-only Blue SMS panel smoke (never allocates).
 *
 *   PANEL_USER=... PANEL_PASS=... \
 *   TEMP_NUMBERS_API_TOKEN=... \
 *   npx tsx scripts/panel-smoke.ts
 */
import { createLogger } from '../src/lib/logger.js';
import { BlueSmsAgentApi } from '../src/panel/agentApi.js';
import { BlueSmsWebAuth } from '../src/panel/webAuth.js';

const logger = createLogger('info');
const site = (process.env.TEMP_NUMBERS_BASE_URL ?? 'https://blue-sms.net').replace(/\/$/, '');
const apiBase = (process.env.BLUE_SMS_API_BASE_URL ?? 'https://api.blue-sms.net').replace(/\/$/, '');
const agentApiBase = (process.env.BLUE_SMS_AGENT_API_BASE_URL ?? 'https://agent-api.blue-sms.net').replace(/\/$/, '');
const user = process.env.PANEL_USER ?? process.env.TEMP_NUMBERS_AGENT_USERNAME;
const pass = process.env.PANEL_PASS ?? process.env.TEMP_NUMBERS_AGENT_PASSWORD;
const token = process.env.TEMP_NUMBERS_API_TOKEN;

if (!user || !pass) {
  console.error('Set PANEL_USER and PANEL_PASS (agent credentials).');
  process.exit(2);
}

const auth = new BlueSmsWebAuth({ apiBaseUrl: apiBase, siteOrigin: site, logger });
const { token: access, user: me } = await auth.login(user, pass);
const settled = await auth.waitForRole(access, me.role);
console.log(
  JSON.stringify(
    {
      login: { id: me.id, username: me.username, role: me.role, status: me.status },
      authMe: { id: settled.id, role: settled.role },
    },
    null,
    2,
  ),
);

if (!token) {
  console.log(JSON.stringify({ agentApi: 'skipped (TEMP_NUMBERS_API_TOKEN not set)' }));
  process.exit(0);
}

const api = new BlueSmsAgentApi({ baseUrl: agentApiBase, token, logger });
const ranges = await api.listRanges();
const clients = await api.listClients();
console.log(
  JSON.stringify(
    {
      agentApi: {
        ranges: ranges.length,
        clients: clients.length,
        sampleRanges: ranges.slice(0, 3).map((r) => ({ id: r.id, name: r.name, free: r.freeCount })),
      },
    },
    null,
    2,
  ),
);
