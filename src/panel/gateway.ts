import type { Logger } from '../lib/logger.js';
import { PanelError } from '../lib/errors.js';
import { TtlCache } from '../lib/ttlCache.js';
import type { BlueSmsAgentApi } from './agentApi.js';
import type { BlueSmsWebApi } from './webApi.js';
import type { BlueSmsWebAuth } from './webAuth.js';
import type {
  AllocateNumbersInput,
  AllocationResult,
  BulkAllocationRecord,
  CredentialCheck,
  PanelClient,
  PanelNumber,
  RangeInfo,
  RangeStock,
  SmsRecord,
  TempNumbersGateway,
} from './types.js';

const STOCK_TTL_MS = 30_000;
const CLIENTS_TTL_MS = 60_000;
const RANGE_TTL_MS = 2 * 60_000;

/** Production gateway: Agent API Bearer for inventory/allocate; web auth for link + heartbeat. */
export class PanelGateway implements TempNumbersGateway {
  private readonly stockCache = new TtlCache<'all', RangeStock[]>(STOCK_TTL_MS);
  private readonly clientsCache = new TtlCache<'all', PanelClient[]>(CLIENTS_TTL_MS);
  private readonly rangesCache = new TtlCache<'all', RangeInfo[]>(RANGE_TTL_MS);

  constructor(
    private readonly agentApi: BlueSmsAgentApi | null,
    private readonly webApi: BlueSmsWebApi,
    private readonly webAuth: BlueSmsWebAuth,
    private readonly agentCreds: { username: string; password: string },
    private readonly logger: Logger,
  ) {}

  listClients(): Promise<PanelClient[]> {
    return this.clientsCache.get('all', async () => {
      if (this.agentApi) {
        try {
          return await this.agentApi.listClients();
        } catch (err) {
          this.logger.warn({ err }, 'Agent API listClients failed; falling back to web API');
        }
      }
      return this.webApi.listClients();
    });
  }

  async findClientByUsername(username: string): Promise<PanelClient | null> {
    const matches = await this.listClients();
    return matches.find((c) => c.username.toLowerCase() === username.toLowerCase()) ?? null;
  }

  async findClientById(id: number): Promise<PanelClient | null> {
    const cached = (await this.listClients()).find((c) => c.id === id);
    if (cached) return cached;
    this.clientsCache.clear();
    return (await this.listClients()).find((c) => c.id === id) ?? null;
  }

  listStock(): Promise<RangeStock[]> {
    return this.stockCache.get('all', async () => {
      const ranges = await this.listAgentRanges();
      return ranges
        .filter((r) => (r.freeCount ?? 0) > 0)
        .map((r) => ({
          rangeName: r.name,
          available: r.freeCount ?? 0,
          agentPayout: bestPayout(r.agentPayouts),
        }))
        .sort((a, b) => a.rangeName.localeCompare(b.rangeName));
    });
  }

  refresh(): void {
    this.rangesCache.clear();
    this.stockCache.clear();
    this.clientsCache.clear();
  }

  listAgentRanges(): Promise<RangeInfo[]> {
    return this.rangesCache.get('all', async () => {
      if (this.agentApi) {
        try {
          return await this.agentApi.listRanges();
        } catch (err) {
          this.logger.warn({ err }, 'Agent API listRanges failed; falling back to web API');
        }
      }
      return this.webApi.listRanges();
    });
  }

  async resolveRange(rangeName: string): Promise<RangeInfo | null> {
    const find = (list: RangeInfo[]) => list.find((r) => r.name === rangeName) ?? null;
    const hit = find(await this.listAgentRanges());
    if (hit) return hit;
    this.rangesCache.clear();
    return find(await this.listAgentRanges());
  }

  async getUnallocatedNumbers(rangeId: number, limit: number): Promise<PanelNumber[]> {
    if (this.agentApi) {
      try {
        return await this.agentApi.firstAvailableNumbers(rangeId, limit);
      } catch (err) {
        if (err instanceof PanelError && err.kind === 'busy') throw err;
        this.logger.warn({ err }, 'Agent API firstAvailableNumbers failed; falling back to web API');
      }
    }
    return this.webApi.listAvailableNumbers(rangeId, limit);
  }

  async getClientNumbers(clientId: number, rangeId?: number): Promise<PanelNumber[]> {
    if (this.agentApi) {
      try {
        return await this.agentApi.listClientNumbers(clientId, rangeId);
      } catch (err) {
        if (err instanceof PanelError && err.kind === 'busy') throw err;
        this.logger.warn({ err }, 'Agent API listClientNumbers failed; falling back to web API');
      }
    }
    return this.webApi.listClientNumbers(clientId, rangeId);
  }

  async allocateNumbers(input: AllocateNumbersInput): Promise<AllocationResult> {
    try {
      if (this.agentApi) {
        try {
          return await this.agentApi.allocate(input);
        } catch (err) {
          if (err instanceof PanelError && (err.kind === 'busy' || err.kind === 'auth')) throw err;
          this.logger.warn({ err }, 'Agent API allocate failed; falling back to web API bulk assignment');
        }
      }
      return await this.webApi.allocateNumbers(input);
    } finally {
      this.stockCache.clear();
    }
  }

  checkPanel(): Promise<void> {
    return this.webAuth.pingAgent(this.agentCreds.username, this.agentCreds.password);
  }

  verifyClientCredentials(username: string, password: string): Promise<CredentialCheck> {
    return this.webAuth.verifyClientCredentials(username, password);
  }

  async listClientSms(clientId: number, since: Date): Promise<SmsRecord[]> {
    const client = await this.findClientById(clientId);
    const rows = await this.listRecentSms({ since, pageSize: 100 });
    if (!client) return rows;
    return rows.filter((r) => r.clientUsername.toLowerCase() === client.username.toLowerCase() && r.receivedAt >= since);
  }

  async listRecentSms(opts?: { pageSize?: number; since?: Date }): Promise<SmsRecord[]> {
    const pageSize = opts?.pageSize ?? 50;
    if (this.agentApi) {
      try {
        const rows = await this.agentApi.listMessages({ pageSize, dateFrom: opts?.since?.toISOString() });
        return opts?.since ? rows.filter((r) => r.receivedAt >= opts.since!) : rows;
      } catch (err) {
        if (err instanceof PanelError && err.kind === 'busy') throw err;
        this.logger.warn({ err }, 'Agent API messages/CDR poll failed; trying web API');
      }
    }
    const rows = await this.webApi.listMessages({ pageSize });
    return opts?.since ? rows.filter((r) => r.receivedAt >= opts.since!) : rows;
  }

  async latestBulkAllocation(_clientUsername: string): Promise<BulkAllocationRecord | null> {
    // Blue SMS does not expose the intSwitch bulk-history CSV; OTP gate seeds without it.
    return null;
  }
}

function bestPayout(payouts?: Record<string, number>): number {
  if (!payouts) return 0;
  return Math.max(0, ...Object.values(payouts).map(Number).filter((n) => Number.isFinite(n)));
}
