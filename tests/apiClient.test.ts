import { afterEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../src/lib/logger.js';
import { BlueSmsAgentApi, normaliseAllocationResult } from '../src/panel/agentApi.js';
import { BlueSmsWebApi } from '../src/panel/webApi.js';
import type { BlueSmsWebAuth } from '../src/panel/webAuth.js';

afterEach(() => vi.unstubAllGlobals());

function capture(response: unknown, status = 201) {
  const calls: Array<{ url: string; body: unknown; auth: string | null }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null, auth: new Headers(init.headers).get('Authorization') });
    return new Response(JSON.stringify(response), { status, headers: { 'Content-Type': 'application/json' } });
  });
  return calls;
}

describe('BlueSmsAgentApi.allocate', () => {
  const numbers = [
    { id: 90211, number: '201234567890' },
    { id: 90212, number: '201234567891' },
  ];

  it('posts number_ids + payment_term to Agent API /v1/allocations', async () => {
    const calls = capture({ success: true, data: { created_count: 2, assignment_ids: [7101, 7102] } });
    const api = new BlueSmsAgentApi({ baseUrl: 'https://agent-api.blue-sms.net', token: 'tok', logger: silentLogger });
    const result = await api.allocate({ clientId: 47, rangeId: 10, payout: 0.018, payterm: '7/1', numbers });
    expect(calls[0]).toMatchObject({
      url: 'https://agent-api.blue-sms.net/v1/allocations',
      auth: 'Bearer tok',
      body: {
        client_id: 47,
        number_ids: [90211, 90212],
        payment_term: '7/1',
        client_price_per_sms: 0.018,
        notes: null,
      },
    });
    expect(result.totalUpdated).toBe(2);
    expect(result.assignmentIds).toEqual([7101, 7102]);
  });

  it('maps HTTP 429 to PanelError busy (not a per-user cooldown)', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: false, error: { code: 'RATE_LIMIT', message: 'busy' } }), { status: 429 }));
    const api = new BlueSmsAgentApi({ baseUrl: 'https://agent-api.blue-sms.net', token: 'tok', logger: silentLogger });
    await expect(api.allocate({ clientId: 1, rangeId: 10, payout: 0.01, payterm: '7/1', numbers })).rejects.toMatchObject({ kind: 'busy', status: 429 });
  });
});

describe('normaliseAllocationResult', () => {
  it('accepts created_count, assigned, and updated shapes', () => {
    expect(normaliseAllocationResult({ created_count: 3 }).totalUpdated).toBe(3);
    expect(normaliseAllocationResult({ assigned: 4 }).totalUpdated).toBe(4);
    expect(normaliseAllocationResult({ updated: 5 }).totalUpdated).toBe(5);
    expect(normaliseAllocationResult({ assigned_count: 2, assignment_ids: [1, 2] }).totalUpdated).toBe(2);
    expect(normaliseAllocationResult({ assignment_ids: [9, 8, 7] }).totalUpdated).toBe(3);
  });
});

describe('BlueSmsAgentApi.firstAvailableNumbers', () => {
  it('pages until unassigned numbers are found', async () => {
    const pages: unknown[] = [
      {
        success: true,
        data: {
          items: [{ id: 1, msisdn: '111', range_id: 10, assigned_client: { id: 7 }, status: 'assigned' }],
          pagination: { page: 1, page_size: 100, total_pages: 2 },
        },
      },
      {
        success: true,
        data: {
          items: [{ id: 2, msisdn: '222', range_id: 10, assigned_client: null, status: 'assigned', assigned_agent_payout: 0.01 }],
          pagination: { page: 2, page_size: 100, total_pages: 2 },
        },
      },
    ];
    vi.stubGlobal('fetch', async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      return new Response(JSON.stringify(pages[page - 1] ?? { success: true, data: { items: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const api = new BlueSmsAgentApi({ baseUrl: 'https://agent-api.blue-sms.net', token: 'tok', logger: silentLogger });
    const nums = await api.firstAvailableNumbers(10, 1);
    expect(nums).toEqual([expect.objectContaining({ id: 2, number: '222', clientId: 0, rangeId: 10 })]);
  });

  it('does not treat already-assigned rows as free stock when assigned_client is a bare id', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            items: [
              { id: 1, number: '111', range_id: 10, assigned_client: 7, status: 'assigned' },
              { id: 2, number: '222', range_id: 10, assigned_client: null, assigned_client_id: 8, status: 'assigned' },
              { id: 3, number: '333', range_id: 10, assigned_client: null, status: 'available' },
            ],
            pagination: { page: 1, page_size: 100, total_pages: 1 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const api = new BlueSmsAgentApi({ baseUrl: 'https://agent-api.blue-sms.net', token: 'tok', logger: silentLogger });
    const nums = await api.firstAvailableNumbers(10, 2);
    expect(nums).toEqual([expect.objectContaining({ id: 3, number: '333', clientId: 0 })]);
  });
});

describe('BlueSmsWebApi.allocateNumbers', () => {
  it('posts priced bulk-allocations, polls to completed, and downloads MSISDNs', async () => {
    const calls: Array<{ url: string; body: unknown; method?: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null, method });
      if (u.includes('/my/sms/bulk-allocations') && method === 'POST') {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              batches: [{ id: 99, status: 'queued', total_assigned: 0, total_requested: 2 }],
              total_assigned: 0,
              status: 'queued',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.includes('/my/sms/bulk-allocations') && method === 'GET' && !u.includes('/download/')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [{ id: 99, status: 'completed', total_assigned: 2, total_requested: 2 }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.includes('/download/txt')) {
        return new Response('234111\n234222\n', { status: 200, headers: { 'Content-Type': 'text/plain' } });
      }
      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const auth = {
      login: async () => ({ token: 'jwt-web', user: { id: 1, role: 'agent' } }),
    } as unknown as BlueSmsWebAuth;
    const api = new BlueSmsWebApi(auth, {
      apiBaseUrl: 'https://api.blue-sms.net',
      siteOrigin: 'https://blue-sms.net',
      username: 'agent',
      password: 'pw',
      logger: silentLogger,
    });
    const result = await api.allocateNumbers({
      clientId: 47,
      rangeId: 321,
      payout: 0.008,
      payterm: '7/1',
      numbers: [
        { id: 1, number: '201' },
        { id: 2, number: '202' },
      ],
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toContain('/api/v1/my/sms/bulk-allocations');
    expect(post?.url).not.toContain('/assignments/numbers/bulk');
    expect(post?.body).toMatchObject({
      range_ids: [321],
      target_client_ids: [47],
      payment_term: '7/1',
      qty_each_range: 2,
      client_price_per_sms: 0.008,
    });
    expect(result.totalUpdated).toBe(2);
    expect(result.numbers).toEqual(['234111', '234222']);
  });
});

describe('BlueSmsWebApi.listAvailableNumbers', () => {
  it('pages past client-assigned rows until it finds unassigned stock for the range', async () => {
    const pages: Record<string, unknown>[] = [
      {
        success: true,
        data: {
          items: [
            { id: 1, msisdn: '111', range_id: 321, range_name: 'Nigeria|Glo|SH-01', assigned_client: { id: 99 }, status: 'assigned' },
            { id: 2, msisdn: '222', range_id: 321, range_name: 'Nigeria|Glo|SH-01', assigned_client: { id: 98 }, status: 'assigned' },
          ],
          pagination: { page: 1, page_size: 100, total_pages: 2 },
        },
      },
      {
        success: true,
        data: {
          items: [
            { id: 3, msisdn: '333', range_id: 321, range_name: 'Nigeria|Glo|SH-01', assigned_client: null, status: 'assigned', assigned_agent_payout: 0.012 },
            { id: 4, msisdn: '444', range_id: 999, range_name: 'Other', assigned_client: null, status: 'assigned' },
            { id: 5, msisdn: '555', range_id: 321, range_name: 'Nigeria|Glo|SH-01', assigned_client: null, status: 'assigned', assigned_agent_payout: 0.012 },
          ],
          pagination: { page: 2, page_size: 100, total_pages: 2 },
        },
      },
    ];
    let pageCalls = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      pageCalls += 1;
      const u = new URL(url);
      const page = Number(u.searchParams.get('page') ?? '1');
      return new Response(JSON.stringify(pages[page - 1] ?? { success: true, data: { items: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const auth = {
      login: async () => ({ token: 'jwt-web', user: { id: 1, role: 'agent' } }),
    } as unknown as BlueSmsWebAuth;
    const api = new BlueSmsWebApi(auth, {
      apiBaseUrl: 'https://api.blue-sms.net',
      siteOrigin: 'https://blue-sms.net',
      username: 'agent',
      password: 'pw',
      logger: silentLogger,
    });
    const nums = await api.listAvailableNumbers(321, 2);
    expect(pageCalls).toBeGreaterThanOrEqual(2);
    expect(nums).toEqual([
      expect.objectContaining({ id: 3, number: '333', clientId: 0, rangeId: 321 }),
      expect.objectContaining({ id: 5, number: '555', clientId: 0, rangeId: 321 }),
    ]);
  });

  it('pages client numbers past the first 100 assigned rows', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      msisdn: `100${i}`,
      range_id: 321,
      assigned_client: { id: 47 },
    }));
    const page2 = [{ id: 101, msisdn: '200', range_id: 321, assigned_client: { id: 47 } }];
    vi.stubGlobal('fetch', async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      const items = page === 1 ? page1 : page === 2 ? page2 : [];
      return new Response(JSON.stringify({ success: true, data: { items, pagination: { page, page_size: 100, total_pages: 2 } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const auth = {
      login: async () => ({ token: 'jwt-web', user: { id: 1, role: 'agent' } }),
    } as unknown as BlueSmsWebAuth;
    const api = new BlueSmsWebApi(auth, {
      apiBaseUrl: 'https://api.blue-sms.net',
      siteOrigin: 'https://blue-sms.net',
      username: 'agent',
      password: 'pw',
      logger: silentLogger,
    });
    const nums = await api.listClientNumbers(47, 321);
    expect(nums).toHaveLength(101);
    expect(nums.at(-1)).toMatchObject({ id: 101, number: '200', clientId: 47 });
  });
});
