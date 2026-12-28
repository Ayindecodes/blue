import type { Logger } from '../lib/logger.js';
import { PanelError } from '../lib/errors.js';
import { assignedClientId } from './assignedClient.js';
import { panelRequest, readJson } from './http.js';
import type {
  AllocateNumbersInput,
  AllocationResult,
  PanelClient,
  PanelNumber,
  RangeInfo,
  SmsRecord,
} from './types.js';

interface ApiEnvelope<T> {
  success?: boolean;
  message?: string;
  data?: T;
  request_id?: string;
  error?: { code?: string; message?: string; details?: unknown };
}

interface Page<T> {
  items: T[];
  pagination?: {
    page?: number;
    page_size?: number;
    total_items?: number;
    total_pages?: number;
    has_more?: boolean;
    next_cursor?: string | null;
  };
}

interface RawClient {
  id: number | string;
  username: string;
  status?: string;
  numbers_count?: number;
}

interface RawRange {
  id: number | string;
  range_name?: string;
  name?: string;
  prefix?: string | null;
  free_numbers_count?: number;
  numbers_count?: number;
  is_active?: boolean;
  status?: string;
  agent_payouts?: Record<string, number>;
}

interface RawNumber {
  id: number | string;
  msisdn?: string;
  number?: string;
  range_id?: number | string;
  range_name?: string;
  status?: string;
  assigned_client?: { id?: number; username?: string } | number | string | null;
  assigned_client_id?: number | string | null;
  assigned_agent_payout?: number | null;
  assigned_client_payout?: number | null;
  active_assignment_id?: number | null;
}

interface RawCdr {
  id?: number | string;
  message_at?: string;
  delivered_at?: string;
  range_name?: string;
  number?: string;
  cli?: string;
  sms?: string;
  message?: string;
  body?: string;
  extracted_code?: string | null;
  client?: { id?: number; username?: string } | null;
}

export interface AgentApiOptions {
  /** https://agent-api.blue-sms.net */
  baseUrl: string;
  /** Agent Developer API Bearer key (TEMP_NUMBERS_API_TOKEN). */
  token: string;
  logger: Logger;
  defaultPageSize?: number;
}

/**
 * Blue SMS Agent Developer API (`https://agent-api.blue-sms.net/v1/...`).
 * Prefer this over scraping; requires a panel-issued API key.
 */
export class BlueSmsAgentApi {
  constructor(private readonly opts: AgentApiOptions) {}

  private url(path: string, query?: Record<string, string | number | undefined | null>): string {
    const base = this.opts.baseUrl.replace(/\/$/, '');
    const p = path.startsWith('/') ? path : `/${path}`;
    const u = new URL(`${base}${p}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
      }
    }
    return u.toString();
  }

  private async call<T>(method: string, path: string, opts?: { query?: Record<string, string | number | undefined | null>; json?: unknown; okStatuses?: number[] }): Promise<T> {
    const okStatuses = opts?.okStatuses ?? [200, 201, 202];
    const res = await panelRequest(this.url(path, opts?.query), {
      method,
      json: opts?.json,
      headers: { Authorization: `Bearer ${this.opts.token}` },
      raw: true,
    });
    const body = await readJson<ApiEnvelope<T>>(res, path);
    if (res.status === 401) {
      throw new PanelError(body.error?.message ?? 'Agent API unauthorized — check TEMP_NUMBERS_API_TOKEN', 'auth', 401);
    }
    if (res.status === 429) {
      throw new PanelError(body.error?.message ?? body.message ?? 'Agent API busy (HTTP 429)', 'busy', 429);
    }
    const code = body.error?.code ?? '';
    if (code === 'CDR_BUSY' || /busy/i.test(code)) {
      throw new PanelError(body.error?.message ?? 'CDR requests are busy; retry shortly.', 'busy', res.status);
    }
    if (!okStatuses.includes(res.status) || body.success === false) {
      throw new PanelError(body.error?.message ?? body.message ?? `Agent API ${path} failed (HTTP ${res.status})`, 'protocol', res.status);
    }
    return (body.data ?? (body as unknown as T)) as T;
  }

  private async pageAll<T>(path: string, query: Record<string, string | number | undefined | null>, map: (row: T) => unknown, maxPages = 50): Promise<unknown[]> {
    const pageSize = this.opts.defaultPageSize ?? 100;
    const out: unknown[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const data = await this.call<Page<T> | T[]>('GET', path, { query: { ...query, page, page_size: pageSize } });
      const items = Array.isArray(data) ? data : (data.items ?? []);
      out.push(...items.map(map));
      if (items.length < pageSize) break;
      const totalPages = Array.isArray(data) ? undefined : data.pagination?.total_pages;
      if (totalPages && page >= totalPages) break;
    }
    return out;
  }

  async listClients(search?: string): Promise<PanelClient[]> {
    const rows = (await this.pageAll<RawClient>(
      '/v1/clients',
      { search, status: 'active' },
      (r) => ({
        id: Number(r.id),
        username: r.username,
        active: !r.status || r.status === 'active',
        lastLogin: null,
      }),
    )) as PanelClient[];
    return rows;
  }

  async listRanges(): Promise<RangeInfo[]> {
    const rows = (await this.pageAll<RawRange>(
      '/v1/ranges',
      {},
      (r) => ({
        id: Number(r.id),
        name: String(r.range_name ?? r.name ?? r.id),
        prefix: String(r.prefix ?? ''),
        freeCount: Number(r.free_numbers_count ?? 0),
        agentPayouts: r.agent_payouts,
      }),
    )) as RangeInfo[];
    return rows.filter((r) => r.id > 0);
  }

  async listNumbers(filter: {
    rangeId?: number;
    clientId?: number;
    allocation?: 'available' | 'assigned';
    page?: number;
    pageSize?: number;
  }): Promise<PanelNumber[]> {
    const data = await this.call<Page<RawNumber>>('GET', '/v1/numbers', {
      query: {
        range_id: filter.rangeId,
        client_id: filter.clientId,
        allocation: filter.allocation,
        page: filter.page ?? 1,
        page_size: filter.pageSize ?? this.opts.defaultPageSize ?? 100,
      },
    });
    const items = data.items ?? [];
    return items.map(mapNumber);
  }

  /**
   * Free numbers for a range. Agent API `allocation=available` can still front-load
   * client-assigned rows; page until we collect `limit` with clientId === 0.
   */
  async firstAvailableNumbers(rangeId: number, limit: number): Promise<PanelNumber[]> {
    const want = Math.max(limit, 1);
    const pageSize = Math.min(Math.max(want * 2, 100), 500);
    const out: PanelNumber[] = [];
    const maxPages = 50;

    for (let page = 1; page <= maxPages && out.length < want; page++) {
      const data = await this.call<Page<RawNumber>>('GET', '/v1/numbers', {
        query: {
          range_id: rangeId,
          allocation: 'available',
          page,
          page_size: pageSize,
        },
      });
      const items = data.items ?? [];
      if (items.length === 0) break;

      for (const raw of items) {
        const n = mapNumber(raw);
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
      this.opts.logger.warn({ rangeId, limit: want }, 'No unassigned numbers found after paging Agent API /v1/numbers');
    }
    return out.slice(0, want);
  }

  async listClientNumbers(clientId: number, rangeId?: number): Promise<PanelNumber[]> {
    return (await this.pageAll<RawNumber>(
      '/v1/numbers',
      { client_id: clientId, range_id: rangeId, allocation: 'assigned' },
      mapNumber,
    )) as PanelNumber[];
  }

  /**
   * POST /v1/allocations — accepts response shapes with created_count, assigned, updated, assignment_ids.
   */
  async allocate(input: AllocateNumbersInput): Promise<AllocationResult> {
    const body = await this.call<Record<string, unknown>>(
      'POST',
      '/v1/allocations',
      {
        json: {
          client_id: input.clientId,
          number_ids: input.numbers.map((n) => n.id),
          payment_term: input.payterm,
          client_price_per_sms: input.payout,
          notes: input.notes ?? null,
        },
        okStatuses: [200, 201, 202],
      },
    );
    return normaliseAllocationResult(body ?? {});
  }

  /** Prefer /v1/cdr; also tries /v1/messages when present (kickoff fallback name). */
  async listMessages(opts?: { page?: number; pageSize?: number; number?: string; dateFrom?: string }): Promise<SmsRecord[]> {
    const page = opts?.page ?? 1;
    const pageSize = opts?.pageSize ?? 50;
    const query = {
      page,
      page_size: pageSize,
      number: opts?.number,
      date_from: opts?.dateFrom,
    };
    try {
      const data = await this.call<Page<RawCdr>>('GET', '/v1/cdr', { query });
      return (data.items ?? []).map(mapCdr);
    } catch (err) {
      if (err instanceof PanelError && err.status === 404) {
        const data = await this.call<Page<RawCdr>>('GET', '/v1/messages', { query });
        return (data.items ?? []).map(mapCdr);
      }
      throw err;
    }
  }
}

function mapNumber(r: RawNumber): PanelNumber {
  return {
    id: Number(r.id),
    rangeName: String(r.range_name ?? ''),
    number: String(r.msisdn ?? r.number ?? ''),
    agentPayout: Number(r.assigned_agent_payout ?? 0),
    clientId: assignedClientId(r),
    clientPayout: Number(r.assigned_client_payout ?? 0),
    rangeId: r.range_id !== undefined ? Number(r.range_id) : undefined,
  };
}

function mapCdr(r: RawCdr): SmsRecord {
  const at = r.message_at || r.delivered_at || new Date().toISOString();
  return {
    id: r.id,
    receivedAt: new Date(at),
    rangeName: String(r.range_name ?? ''),
    number: String(r.number ?? ''),
    cli: String(r.cli ?? ''),
    clientUsername: String(r.client?.username ?? ''),
    body: r.sms ?? r.message ?? r.body,
    extractedCode: r.extracted_code,
  };
}

/**
 * Blue SMS allocate responses have varied across builds:
 * - `{ created_count, assignment_ids }`
 * - `{ assigned }` / `{ updated }`
 * - `{ assigned_count }` / `{ updated_count }`
 */
export function normaliseAllocationResult(data: Record<string, unknown>): AllocationResult {
  const assigned = num(data.assigned) ?? num(data.assigned_count) ?? num(data.created_count) ?? num(data.updated) ?? num(data.updated_count) ?? num(data.total_updated);
  const ids = Array.isArray(data.assignment_ids) ? data.assignment_ids.map(Number).filter((n) => Number.isFinite(n)) : undefined;
  const totalUpdated = assigned ?? ids?.length ?? 0;
  return { totalUpdated, assignmentIds: ids, raw: data };
}

function num(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
