import type { Logger } from '../lib/logger.js';
import { PanelError } from '../lib/errors.js';
import { panelRequest, readJson } from './http.js';
import type { PanelClient, RangeInfo, SmsRecord } from './types.js';
import type { BlueSmsWebAuth } from './webAuth.js';

interface ApiEnvelope<T> {
  success?: boolean;
  message?: string;
  data?: T;
  error?: { code?: string; message?: string };
}

interface Page<T> {
  items: T[];
  pagination?: { page?: number; page_size?: number; total_items?: number; total_pages?: number };
}

/**
 * Authenticated calls to the Blue SMS web API (`api.blue-sms.net/api/v1/my/sms/...`)
 * using a short-lived agent JWT from username/password. Used for heartbeat CDR and
 * as a messages poll path when the Agent API webhook is unreachable.
 */
export class BlueSmsWebApi {
  private token: string | null = null;
  private tokenExpiresAt = 0;

  constructor(
    private readonly auth: BlueSmsWebAuth,
    private readonly opts: {
      apiBaseUrl: string;
      siteOrigin: string;
      username: string;
      password: string;
      logger: Logger;
    },
  ) {}

  private url(path: string, query?: Record<string, string | number | undefined | null>): string {
    const base = this.opts.apiBaseUrl.replace(/\/$/, '');
    const p = path.startsWith('/') ? path : `/${path}`;
    const full = `${base}${p.startsWith('/api/') ? p : `/api/v1${p}`}`;
    const u = new URL(full);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
      }
    }
    return u.toString();
  }

  private async bearer(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;
    const { token } = await this.auth.login(this.opts.username, this.opts.password);
    this.token = token;
    // Access tokens from probe were ~24h; refresh early.
    this.tokenExpiresAt = Date.now() + 6 * 60 * 60_000;
    return token;
  }

  private async get<T>(path: string, query?: Record<string, string | number | undefined | null>): Promise<T> {
    const token = await this.bearer();
    const res = await panelRequest(this.url(path, query), {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: this.opts.siteOrigin,
        'User-Agent': 'Mozilla/5.0 (compatible; BlueSmsBot/1.0)',
      },
      raw: true,
    });
    if (res.status === 401) {
      this.token = null;
      const retryToken = await this.bearer();
      const retry = await panelRequest(this.url(path, query), {
        headers: { Authorization: `Bearer ${retryToken}`, Origin: this.opts.siteOrigin },
        raw: true,
      });
      const body = await readJson<ApiEnvelope<T>>(retry, path);
      if (!retry.ok) throw new PanelError(body.message ?? `Web API ${path} failed`, 'protocol', retry.status);
      return body.data as T;
    }
    if (res.status === 429) throw new PanelError('Web API busy (HTTP 429)', 'busy', 429);
    const body = await readJson<ApiEnvelope<T>>(res, path);
    if (!res.ok) throw new PanelError(body.error?.message ?? body.message ?? `Web API ${path} failed`, 'protocol', res.status);
    return body.data as T;
  }

  async listRanges(): Promise<RangeInfo[]> {
    const data = await this.get<Page<{ id: number; range_name: string; prefix?: string | null; free_numbers_count?: number; agent_payouts?: Record<string, number> }>>(
      '/my/sms/ranges',
      { page: 1, page_size: 100 },
    );
    return (data.items ?? []).map((r) => ({
      id: Number(r.id),
      name: r.range_name,
      prefix: String(r.prefix ?? ''),
      freeCount: Number(r.free_numbers_count ?? 0),
      agentPayouts: r.agent_payouts,
    }));
  }

  async listClients(): Promise<PanelClient[]> {
    const data = await this.get<Page<{ id: number; username: string; status?: string }>>('/my/sms/clients', {
      page: 1,
      page_size: 100,
    });
    // Page through a few more if needed
    const items = [...(data.items ?? [])];
    const totalPages = data.pagination?.total_pages ?? 1;
    for (let page = 2; page <= Math.min(totalPages, 20); page++) {
      const more = await this.get<Page<{ id: number; username: string; status?: string }>>('/my/sms/clients', {
        page,
        page_size: 100,
      });
      items.push(...(more.items ?? []));
    }
    return items.map((c) => ({
      id: Number(c.id),
      username: c.username,
      active: !c.status || c.status === 'active',
      lastLogin: null,
    }));
  }

  /**
   * Recent CDR rows. Kickoff names `/api/v1/messages`; Blue SMS exposes SMS as CDR —
   * we try `/messages` first then fall back to `/my/sms/cdr`.
   */
  async listMessages(opts?: { pageSize?: number; page?: number }): Promise<SmsRecord[]> {
    const page = opts?.page ?? 1;
    const pageSize = opts?.pageSize ?? 50;
    try {
      const data = await this.get<Page<Record<string, unknown>>>('/messages', { page, page_size: pageSize });
      return (data.items ?? []).map(mapWebCdr);
    } catch (err) {
      if (err instanceof PanelError && (err.status === 404 || err.kind === 'protocol')) {
        const data = await this.get<Page<Record<string, unknown>>>('/my/sms/cdr', { page, page_size: pageSize });
        return (data.items ?? []).map(mapWebCdr);
      }
      throw err;
    }
  }
}

function mapWebCdr(r: Record<string, unknown>): SmsRecord {
  const client = (r.client as { username?: string } | null) ?? null;
  const at = String(r.message_at ?? r.delivered_at ?? new Date().toISOString());
  return {
    id: r.id as number | string | undefined,
    receivedAt: new Date(at),
    rangeName: String(r.range_name ?? ''),
    number: String(r.number ?? ''),
    cli: String(r.cli ?? ''),
    clientUsername: String(client?.username ?? ''),
    body: typeof r.sms === 'string' ? r.sms : typeof r.message === 'string' ? r.message : undefined,
    extractedCode: (r.extracted_code as string | null | undefined) ?? null,
  };
}
