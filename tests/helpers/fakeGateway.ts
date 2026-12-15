import { PanelError } from '../../src/lib/errors.js';
import type {
  AllocateNumbersInput,
  BulkAllocationRecord,
  CredentialCheck,
  PanelClient,
  PanelNumber,
  RangeInfo,
  RangeStock,
  SmsRecord,
  TempNumbersGateway,
} from '../../src/panel/types.js';

const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));

/**
 * In-memory stand-in for the TempNumbers panel. `allocateNumbers` deliberately overwrites the
 * owner without checking (like an UPDATE ... WHERE id IN (...)) and yields between read and write,
 * so missing locks in the service show up as double allocations in tests.
 */
export class FakeGateway implements TempNumbersGateway {
  clients = new Map<number, PanelClient & { password: string; portal: 'client' | 'agent' }>();
  ranges: RangeInfo[] = [];
  numbers: PanelNumber[] = [];
  sms: Array<SmsRecord & { clientId: number }> = [];
  bulk = new Map<string, BulkAllocationRecord>();

  allocateCalls: AllocateNumbersInput[] = [];
  cdrCalls = 0;
  verifyCalls = 0;
  /** Hooks to inject failures. */
  failNextAllocate: null | 'timeout_but_applied' | 'timeout_not_applied' | 'error' = null;
  failCdr = false;
  failClientNumbers = false;
  throttleLogin = false;
  /** Only allocate the first N numbers of a request (simulates a partial panel update). */
  allocateOnlyFirst: number | null = null;
  /**
   * Simulate web bulk-allocations: assign `qty` free numbers from an offset into the free
   * pool (partial overlap with getUnallocatedNumbers candidates) and report MSISDNs via
   * `result.numbers` (like the bulk-allocation download).
   */
  allocateViaBulkPick = false;

  addClient(id: number, username: string, password = 'secret', opts: { active?: boolean; portal?: 'client' | 'agent' } = {}) {
    this.clients.set(id, { id, username, password, active: opts.active ?? true, lastLogin: null, portal: opts.portal ?? 'client' });
  }

  addRange(id: number, name: string, free: number, agentPayout = 0.01, prefix = '58') {
    this.ranges.push({ id, name, prefix });
    for (let i = 0; i < free; i++) {
      this.numbers.push({
        id: id * 10_000 + i,
        rangeName: name,
        number: `${prefix}${String(id).padStart(5, '0')}${String(i).padStart(4, '0')}`,
        agentPayout,
        clientId: 0,
        clientPayout: 0,
      });
    }
  }

  async findClientByUsername(username: string) {
    const c = [...this.clients.values()].find((x) => x.username.toLowerCase() === username.toLowerCase());
    return c ? { id: c.id, username: c.username, active: c.active, lastLogin: c.lastLogin } : null;
  }

  async findClientById(id: number) {
    const c = this.clients.get(id);
    return c ? { id: c.id, username: c.username, active: c.active, lastLogin: c.lastLogin } : null;
  }

  async listClients() {
    return [...this.clients.values()].map(({ id, username, active, lastLogin }) => ({ id, username, active, lastLogin }));
  }

  async listStock(): Promise<RangeStock[]> {
    const map = new Map<string, RangeStock>();
    for (const n of this.numbers) {
      if (n.clientId !== 0) continue;
      const e = map.get(n.rangeName) ?? { rangeName: n.rangeName, available: 0, agentPayout: 0 };
      e.available++;
      e.agentPayout = Math.max(e.agentPayout, n.agentPayout);
      map.set(n.rangeName, e);
    }
    return [...map.values()];
  }

  panelDown = false;
  async checkPanel() {
    if (this.panelDown) throw new PanelError('Agent credentials rejected by panel', 'auth');
  }

  refreshCalls = 0;
  refresh() {
    this.refreshCalls++;
  }

  async listAgentRanges() {
    return [...this.ranges];
  }

  async resolveRange(name: string) {
    return this.ranges.find((r) => r.name === name) ?? null;
  }

  private rangeName(rangeId: number) {
    return this.ranges.find((r) => r.id === rangeId)?.name;
  }

  async getUnallocatedNumbers(rangeId: number, limit: number) {
    await tick();
    const name = this.rangeName(rangeId);
    return this.numbers.filter((n) => n.rangeName === name && n.clientId === 0).slice(0, limit).map((n) => ({ ...n }));
  }

  async getClientNumbers(clientId: number, rangeId?: number) {
    await tick();
    if (this.failClientNumbers) throw new PanelError('view_mynumbers down', 'unavailable');
    const name = rangeId === undefined ? undefined : this.rangeName(rangeId);
    return this.numbers.filter((n) => n.clientId === clientId && (!name || n.rangeName === name)).map((n) => ({ ...n }));
  }

  async allocateNumbers(input: AllocateNumbersInput) {
    this.allocateCalls.push(input);
    await tick(5);
    const failure = this.failNextAllocate;
    this.failNextAllocate = null;
    if (failure === 'error') throw new PanelError('allocate_numbers failed: boom', 'protocol');
    if (failure === 'timeout_not_applied') throw new PanelError('timeout', 'timeout');

    if (this.allocateViaBulkPick) {
      const name =
        this.rangeName(input.rangeId) ??
        this.numbers.find((n) => n.id === input.numbers[0]?.id)?.rangeName;
      const free = this.numbers.filter((n) => n.clientId === 0 && (!name || n.rangeName === name));
      const qty = input.numbers.length;
      // Offset into the free pool so only a subset overlaps candidates (which take from the start).
      const offset = Math.max(1, Math.floor(qty / 2));
      const picked = free.slice(offset, offset + qty);
      for (const n of picked) {
        n.clientId = input.clientId;
        n.clientPayout = input.payout;
      }
      if (failure === 'timeout_but_applied') throw new PanelError('timeout', 'timeout');
      return { totalUpdated: picked.length, numbers: picked.map((n) => n.number) };
    }

    const ids = new Set(input.numbers.slice(0, this.allocateOnlyFirst ?? undefined).map((n) => n.id));
    let updated = 0;
    for (const n of this.numbers) {
      if (ids.has(n.id)) {
        n.clientId = input.clientId; // no ownership check, on purpose
        n.clientPayout = input.payout;
        updated++;
      }
    }
    if (failure === 'timeout_but_applied') throw new PanelError('timeout', 'timeout');
    return { totalUpdated: updated };
  }

  async verifyClientCredentials(username: string, password: string): Promise<CredentialCheck> {
    this.verifyCalls++;
    if (this.throttleLogin) return { ok: false, reason: 'throttled' };
    const c = [...this.clients.values()].find((x) => x.username.toLowerCase() === username.toLowerCase());
    if (!c || c.password !== password) return { ok: false, reason: 'invalid' };
    return c.portal === 'client' ? { ok: true, portal: 'client', userId: c.id } : { ok: false, reason: 'not_client' };
  }

  async listClientSms(clientId: number, since: Date) {
    this.cdrCalls++;
    if (this.failCdr) throw new PanelError('CDR down', 'unavailable');
    return this.sms.filter((s) => s.clientId === clientId && s.receivedAt >= since);
  }

  async listRecentSms(opts?: { pageSize?: number; since?: Date }) {
    this.cdrCalls++;
    if (this.failCdr) throw new PanelError('CDR down', 'unavailable');
    let rows = this.sms.map(({ clientId: _c, ...s }) => s);
    if (opts?.since) rows = rows.filter((s) => s.receivedAt >= opts.since!);
    return rows.slice(0, opts?.pageSize ?? 50);
  }

  async latestBulkAllocation(clientUsername: string) {
    return this.bulk.get(clientUsername.toLowerCase()) ?? null;
  }

  /** Simulates SMS arriving on a number (visible through the CDR). */
  receiveSms(number: string, at = new Date(), cli = 'WhatsApp') {
    const n = this.numbers.find((x) => x.number === number);
    if (!n) throw new Error(`unknown number ${number}`);
    const client = this.clients.get(n.clientId);
    this.sms.push({ clientId: n.clientId, receivedAt: at, rangeName: n.rangeName, number, cli, clientUsername: client?.username ?? '' });
  }

  /** Simulates the agent taking numbers back from a client on the panel. */
  takeBack(numbers: string[]) {
    for (const n of this.numbers) if (numbers.includes(n.number)) n.clientId = 0;
  }

  ownersOf(numbers: string[]) {
    return numbers.map((x) => this.numbers.find((n) => n.number === x)?.clientId);
  }
}
