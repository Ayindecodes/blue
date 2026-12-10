/**
 * Read-only instance check for a Blue SMS bot env file.
 * Does not allocate. Prints JSON to stdout.
 */
import { silentLogger } from '../lib/logger.js';
import { BlueSmsAgentApi } from '../panel/agentApi.js';
import { BlueSmsWebAuth } from '../panel/webAuth.js';

const site = (process.env.TEMP_NUMBERS_BASE_URL ?? 'https://blue-sms.net').replace(/\/$/, '');
const apiBase = (process.env.BLUE_SMS_API_BASE_URL ?? 'https://api.blue-sms.net').replace(/\/$/, '');
const agentApiBase = (process.env.BLUE_SMS_AGENT_API_BASE_URL ?? 'https://agent-api.blue-sms.net').replace(/\/$/, '');
const username = process.env.TEMP_NUMBERS_AGENT_USERNAME ?? '';
const password = process.env.TEMP_NUMBERS_AGENT_PASSWORD ?? '';
const token = process.env.TEMP_NUMBERS_API_TOKEN;
const botToken = process.env.TELEGRAM_BOT_TOKEN;

const out: Record<string, unknown> = { ok: true, checks: [] as Array<Record<string, unknown>> };
const checks = out.checks as Array<Record<string, unknown>>;

function add(status: 'ok' | 'fail' | 'warn' | 'info', area: string, detail: string) {
  checks.push({ status, area, detail });
  if (status === 'fail') out.ok = false;
}

try {
  if (!username || !password) {
    add('fail', 'env', 'TEMP_NUMBERS_AGENT_USERNAME / PASSWORD missing');
  } else {
    const auth = new BlueSmsWebAuth({ apiBaseUrl: apiBase, siteOrigin: site, logger: silentLogger });
    const { user } = await auth.login(username, password);
    add(user.role === 'agent' ? 'ok' : 'warn', 'panel', `logged in as role=${user.role} id=${user.id}`);
  }

  if (!token) {
    add('fail', 'agentApi', 'TEMP_NUMBERS_API_TOKEN missing');
  } else {
    const api = new BlueSmsAgentApi({ baseUrl: agentApiBase, token, logger: silentLogger });
    const ranges = await api.listRanges();
    const clients = await api.listClients();
    add('ok', 'agentApi', `${ranges.length} ranges, ${clients.length} clients`);
  }

  if (!botToken) add('fail', 'telegram', 'TELEGRAM_BOT_TOKEN missing');
  else {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
    const body = (await res.json()) as { ok?: boolean; result?: { username?: string }; description?: string };
    if (body.ok) add('ok', 'telegram', `@${body.result?.username}`);
    else add('fail', 'telegram', body.description ?? `HTTP ${res.status}`);
  }
} catch (err) {
  add('fail', 'error', err instanceof Error ? err.message : String(err));
}

console.log(JSON.stringify(out, null, 2));
process.exit(out.ok ? 0 : 1);
