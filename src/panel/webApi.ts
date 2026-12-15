import type { Logger } from '../lib/logger.js';
import { PanelError } from '../lib/errors.js';
import { panelRequest, readJson } from './http.js';
import type { AllocateNumbersInput, AllocationResult, PanelClient, PanelNumber, RangeInfo, SmsRecord } from './types.js';
import { normaliseAllocationResult } from './agentApi.js';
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

  private async request<T>(
    method: string,
    path: string,
    opts?: { query?: Record<string, string | number | undefined | null>; json?: unknown; okStatuses?: number[] },
  ): Promise<T> {
    const okStatuses = opts?.okStatuses ?? [200, 201, 202];
    const once = async (token: string) => {
      const res = await panelRequest(this.url(path, opts?.query), {
        method,
        json: opts?.json,
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: this.opts.siteOrigin,
          'User-Agent': 'Mozilla/5.0 (compatible; BlueSmsBot/1.0)',
        },
        raw: true,
      });
      return { res, body: await readJson<ApiEnvelope<T>>(res, path) };
    };

    let token = await this.bearer();
    let { res, body } = await once(token);
    if (res.status === 401) {
      this.token = null;
      token = await this.bearer();
      ({ res, body } = await once(token));
    }
    if (res.status === 429) throw new PanelError(body.error?.message ?? 'Web API busy (HTTP 429)', 'busy', 429);
    if (!okStatuses.includes(res.status) || body.success === false) {
      throw new PanelError(body.error?.message ?? body.message ?? `Web API ${path} failed`, 'protocol', res.status);
    }
    return body.data as T;
  }

  private get<T>(path: string, query?: Record<string, string | number | undefined | null>): Promise<T> {
    return this.request('GET', path, { query });
  }

  /** GET that returns a raw text/csv body (bulk-allocation downloads). */
  private async requestText(method: string, path: string): Promise<string> {
    const once = async (token: string) =>
      panelRequest(this.url(path), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: this.opts.siteOrigin,
          'User-Agent': 'Mozilla/5.0 (compatible; BlueSmsBot/1.0)',
        },
        raw: true,
      });

    let token = await this.bearer();
    let res = await once(token);
    if (res.status === 401) {
      this.token = null;
      token = await this.bearer();
      res = await once(token);
    }
    if (res.status === 429) throw new PanelError('Web API busy (HTTP 429)', 'busy', 429);
    if (![200, 201].includes(res.status)) {
      throw new PanelError(`Web API ${path} failed (HTTP ${res.status})`, 'protocol', res.status);
    }
    return res.text();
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

  /**
   * Numbers free for client assignment (agent inventory, no assigned_client).
   *
   * Blue SMS `allocation=available` still returns client-assigned rows first; free
   * stock (assigned_client == null) often starts many pages later. Page until we
   * collect `limit` unassigned numbers for this range_id.
   */
  async listAvailableNumbers(rangeId: number, limit: number): Promise<PanelNumber[]> {
    const want = Math.max(limit, 1);
    const pageSize = Math.min(Math.max(want * 2, 100), 500);
    const out: PanelNumber[] = [];
    const maxPages = 50;

    for (let page = 1; page <= maxPages && out.length < want; page++) {
      const data = await this.get<Page<RawWebNumber>>('/my/sms/numbers', {
        range_id: rangeId,
        allocation: 'available',
        page,
        page_size: pageSize,
      });
      const items = data.items ?? [];
      if (items.length === 0) break;

      for (const raw of items) {
        const n = mapWebNumber(raw);
        if (n.clientId !== 0) continue;
        if (n.rangeId !== undefined && n.rangeId !== rangeId) continue;
        out.push(n);
        if (out.length >= want) break;
      }

      const totalPages = data.pagination?.total_pages;
      if (totalPages) {
        if (page >= totalPages) break;
      } else if (items.length < pageSize) {
        break;
      }
    }

    if (out.length === 0) {
      this.opts.logger.warn({ rangeId, limit: want }, 'No unassigned numbers found after paging web /my/sms/numbers');
    } else if (out.length < want) {
      this.opts.logger.warn(
        { rangeId, wanted: want, found: out.length },
        'Fewer unassigned numbers than requested after paging web /my/sms/numbers',
      );
    }

    return out.slice(0, want);
  }

  /**
   * All numbers currently assigned to a client (optionally filtered by range).
   * Pages through the panel — a single page of 100 truncates busy clients and breaks
   * allocate confirmation (before/after diffs and candidate hits).
   */
  async listClientNumbers(clientId: number, rangeId?: number): Promise<PanelNumber[]> {
    const pageSize = 100;
    const out: PanelNumber[] = [];
    const maxPages = 50;

    for (let page = 1; page <= maxPages; page++) {
      const data = await this.get<Page<RawWebNumber>>('/my/sms/numbers', {
        client_id: clientId,
        range_id: rangeId,
        allocation: 'assigned',
        page,
        page_size: pageSize,
      });
      const items = data.items ?? [];
      if (items.length === 0) break;
      for (const raw of items) {
        const n = mapWebNumber(raw);
        if (n.clientId === clientId) out.push(n);
      }
      const totalPages = data.pagination?.total_pages;
      if (totalPages) {
        if (page >= totalPages) break;
      } else if (items.length < pageSize) {
        break;
      }
    }

    return out;
  }

  /**
   * Fallback allocate path when Agent API Bearer is not configured.
   *
   * Must use POST /my/sms/bulk-allocations (accepts `client_price_per_sms`).
   * Do NOT use /my/sms/assignments/numbers/bulk — that schema has no client price field,
   * so panel CLIENT PAYOUT stays 0 even when the bot stores a payout.
   *
   * Bulk-allocations is async (`queued` → `completed`); we poll then download the txt
   * so the domain layer can confirm the MSISDNs that were actually assigned.
   */
  async allocateNumbers(input: AllocateNumbersInput): Promise<AllocationResult> {
    if (!(input.rangeId > 0)) {
      throw new PanelError('rangeId is required for web bulk-allocations', 'protocol');
    }
    const qty = Math.max(input.numbers.length, 1);
    const data = await this.request<{
      batches?: Array<{ id?: number; status?: string; total_assigned?: number; total_requested?: number }>;
      total_assigned?: number;
      status?: string;
    }>('POST', '/my/sms/bulk-allocations', {
      json: {
        range_ids: [input.rangeId],
        target_client_ids: [input.clientId],
        payment_term: input.payterm,
        qty_each_range: qty,
        client_price_per_sms: input.payout,
        notes: input.notes ?? `bot payout=${input.payout}`,
      },
      okStatuses: [200, 201, 202],
    });

    const batchId = Number(data?.batches?.[0]?.id ?? 0);
    const completed = batchId > 0 ? await this.waitForBulkAllocation(batchId) : null;
    const assigned = Number(completed?.total_assigned ?? data?.total_assigned ?? 0);
    const numbers = batchId > 0 && assigned > 0 ? await this.downloadBulkAllocationNumbers(batchId) : [];

    return {
      totalUpdated: assigned > 0 ? assigned : numbers.length,
      numbers: numbers.length > 0 ? numbers : undefined,
      raw: { ...(data as Record<string, unknown>), batchId, completed },
    };
  }

  /** Poll GET /my/sms/bulk-allocations until the batch leaves `queued` / `running`. */
  private async waitForBulkAllocation(
    batchId: number,
    opts?: { timeoutMs?: number; intervalMs?: number },
  ): Promise<{ id: number; status: string; total_assigned: number; total_requested: number }> {
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const intervalMs = opts?.intervalMs ?? 1_000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const page = await this.get<{
        items?: Array<{ id?: number; status?: string; total_assigned?: number; total_requested?: number }>;
      }>('/my/sms/bulk-allocations', { page: 1, page_size: 20, sort_direction: 'desc' });
      const hit = (page.items ?? []).find((b) => Number(b.id) === batchId);
      if (hit) {
        const status = String(hit.status ?? '').toLowerCase();
        if (status === 'completed' || status === 'done' || status === 'failed' || status === 'error') {
          return {
            id: batchId,
            status,
            total_assigned: Number(hit.total_assigned ?? 0),
            total_requested: Number(hit.total_requested ?? 0),
          };
        }
      }
      await sleep(intervalMs);
    }
    throw new PanelError(`Bulk allocation ${batchId} did not complete in time`, 'timeout');
  }

  private async downloadBulkAllocationNumbers(batchId: number): Promise<string[]> {
    try {
      const text = await this.requestText('GET', `/my/sms/bulk-allocations/${batchId}/download/txt`);
      return text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^\d{6,}$/.test(l));
    } catch (err) {
      this.opts.logger.warn({ err, batchId }, 'Failed to download bulk-allocation numbers txt');
      return [];
    }
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface RawWebNumber {
  id: number | string;
  msisdn?: string;
  number?: string;
  range_id?: number | string;
  range_name?: string;
  status?: string;
  assigned_client?: { id?: number; username?: string } | null;
  assigned_agent_payout?: number | null;
  assigned_client_payout?: number | null;
}

function mapWebNumber(r: RawWebNumber): PanelNumber {
  const clientId = r.assigned_client?.id ? Number(r.assigned_client.id) : 0;
  return {
    id: Number(r.id),
    rangeName: String(r.range_name ?? ''),
    number: String(r.msisdn ?? r.number ?? ''),
    agentPayout: Number(r.assigned_agent_payout ?? 0),
    clientId,
    clientPayout: Number(r.assigned_client_payout ?? 0),
    rangeId: r.range_id !== undefined ? Number(r.range_id) : undefined,
  };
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
