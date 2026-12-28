import { randomUUID } from 'node:crypto';
import type {
  Allocation,
  AuditEntry,
  ClientOverride,
  OtpChannel,
  OtpMessage,
  RangeConfig,
  Settings,
  Store,
  TelegramAccount,
  TelegramAdmin,
  TelegramGroup,
} from '../types.js';

/**
 * In-memory Store with the same semantics as the Postgres one (atomic link transfer,
 * idempotent request keys, one-time waiver consumption). Used by tests and local dry runs.
 */
export function createMemoryStore(now: () => Date = () => new Date()): Store {
  const accounts = new Map<number, TelegramAccount>();
  const overrides = new Map<number, ClientOverride>();
  let settingsData: Partial<Settings> = {};
  const rangeConfigs = new Map<string, RangeConfig>();
  const groups = new Map<number, TelegramGroup>();
  const admins = new Map<number, TelegramAdmin>();
  const allocations = new Map<string, Allocation>();
  const byRequestKey = new Map<string, string>();
  const sms = new Map<string, { clientId: number; number: string; receivedAt: Date }>();
  const otpChannels = new Map<number, OtpChannel>();
  const otpMessages = new Map<string, OtpMessage>();
  const audit: AuditEntry[] = [];

  const clone = <T>(v: T): T => structuredClone(v);
  const latest = (rows: Allocation[]) =>
    rows.sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0))[0] ?? null;

  return {
    accounts: {
      async findByTelegramId(id) {
        const a = accounts.get(id);
        return a ? clone(a) : null;
      },
      async findActiveByClientId(clientId) {
        const a = [...accounts.values()].find((x) => x.clientId === clientId && x.status === 'active');
        return a ? clone(a) : null;
      },
      async listByClientId(clientId) {
        return [...accounts.values()].filter((a) => a.clientId === clientId).map(clone);
      },
      async link(input) {
        const t = now();
        const displaced: TelegramAccount[] = [];
        for (const a of accounts.values()) {
          if (a.clientId === input.clientId && a.status === 'active' && a.telegramUserId !== input.telegramUserId) {
            a.status = 'unlinked';
            a.updatedAt = t;
            displaced.push(clone(a));
          }
        }
        const prev = accounts.get(input.telegramUserId);
        const account: TelegramAccount = {
          telegramUserId: input.telegramUserId,
          telegramUsername: input.telegramUsername,
          clientId: input.clientId,
          clientUsername: input.clientUsername,
          status: 'active',
          linkedAt: t,
          lastUsedAt: prev?.lastUsedAt ?? null,
          createdAt: prev?.createdAt ?? t,
          updatedAt: t,
        };
        accounts.set(input.telegramUserId, account);
        return { account: clone(account), displaced };
      },
      async setStatus(id, status) {
        const a = accounts.get(id);
        if (!a) return null;
        if (status === 'active') {
          const other = [...accounts.values()].find(
            (x) => x.clientId === a.clientId && x.status === 'active' && x.telegramUserId !== id,
          );
          if (other) throw new Error('unique violation: client already has an active link');
        }
        a.status = status;
        a.updatedAt = now();
        return clone(a);
      },
      async touch(id, username) {
        const a = accounts.get(id);
        if (a) {
          a.lastUsedAt = now();
          if (username) a.telegramUsername = username;
        }
      },
      async list({ offset, limit, status }) {
        const all = [...accounts.values()]
          .filter((a) => !status || a.status === status)
          .sort((a, b) => a.clientUsername.toLowerCase().localeCompare(b.clientUsername.toLowerCase()));
        return { items: all.slice(offset, offset + limit).map(clone), total: all.length };
      },
      async count(status) {
        return [...accounts.values()].filter((a) => !status || a.status === status).length;
      },
      async search(query, limit) {
        const q = query.trim().replace(/^@/, '').toLowerCase();
        const asNum = /^\d+$/.test(q) ? Number(q) : null;
        return [...accounts.values()]
          .filter(
            (a) =>
              (asNum !== null && (a.telegramUserId === asNum || a.clientId === asNum)) ||
              a.clientUsername.toLowerCase().includes(q) ||
              (a.telegramUsername ?? '').toLowerCase().includes(q),
          )
          .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active'))
          .slice(0, limit)
          .map(clone);
      },
    },

    overrides: {
      async get(clientId) {
        const o = overrides.get(clientId);
        return o ? clone(o) : null;
      },
      async upsert(clientId, patch, by) {
        const prev = overrides.get(clientId);
        const next: ClientOverride = {
          clientId,
          numberLimit: 'numberLimit' in patch ? (patch.numberLimit ?? null) : (prev?.numberLimit ?? null),
          otpOverride: patch.otpOverride ?? prev?.otpOverride ?? 'none',
          updatedAt: now(),
          updatedBy: by,
        };
        overrides.set(clientId, next);
        return clone(next);
      },
      async consumeOnceOverride(clientId) {
        const o = overrides.get(clientId);
        if (o?.otpOverride !== 'once') return false;
        o.otpOverride = 'none';
        o.updatedAt = now();
        return true;
      },
      async countNumberLimitOverrides() {
        return [...overrides.values()].filter((o) => o.numberLimit !== null).length;
      },
      async countOtpOverrides() {
        return [...overrides.values()].filter((o) => o.otpOverride !== 'none').length;
      },
    },

    settings: {
      async get() {
        return {
          botEnabled: settingsData.botEnabled ?? false,
          numbersPerAdd: settingsData.numbersPerAdd ?? 40,
          otpGate: settingsData.otpGate ?? 20,
          defaultPayout: settingsData.defaultPayout ?? 0,
          otpUnlockAllAt: settingsData.otpUnlockAllAt ?? null,
          payoutRules: (settingsData.payoutRules ?? []).map((r) => ({ ...r })),
        };
      },
      async update(patch) {
        settingsData = { ...settingsData, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
        return this.get();
      },
      async seed(defaults) {
        settingsData = { ...defaults, ...settingsData };
      },
    },

    ranges: {
      async get(name) {
        const r = rangeConfigs.get(name);
        return r ? clone(r) : null;
      },
      async list() {
        return [...rangeConfigs.values()].sort((a, b) => a.rangeName.localeCompare(b.rangeName)).map(clone);
      },
      async upsert(name, patch) {
        const prev = rangeConfigs.get(name);
        const next: RangeConfig = {
          rangeName: name,
          enabled: patch.enabled ?? prev?.enabled ?? true,
          payout: 'payout' in patch ? (patch.payout ?? null) : (prev?.payout ?? null),
          updatedAt: now(),
        };
        rangeConfigs.set(name, next);
        return clone(next);
      },
    },

    groups: {
      async get(chatId) {
        const g = groups.get(chatId);
        return g ? clone(g) : null;
      },
      async list() {
        return [...groups.values()].map(clone);
      },
      async upsert(g) {
        const prev = groups.get(g.chatId);
        const next: TelegramGroup = { ...g, addedBy: prev?.addedBy ?? g.addedBy, createdAt: prev?.createdAt ?? now() };
        groups.set(g.chatId, next);
        return clone(next);
      },
      async remove(chatId) {
        return groups.delete(chatId);
      },
    },

    admins: {
      async get(id) {
        const a = admins.get(id);
        return a ? clone(a) : null;
      },
      async list() {
        return [...admins.values()]
          .sort((a, b) => Number(b.role === 'owner') - Number(a.role === 'owner') || a.createdAt.getTime() - b.createdAt.getTime())
          .map(clone);
      },
      async upsert(a) {
        const prev = admins.get(a.telegramUserId);
        const next: TelegramAdmin = {
          telegramUserId: a.telegramUserId,
          username: a.username ?? prev?.username ?? null,
          role: a.role,
          addedBy: prev?.addedBy ?? a.addedBy,
          createdAt: prev?.createdAt ?? now(),
        };
        admins.set(a.telegramUserId, next);
        return clone(next);
      },
      async remove(id) {
        const a = admins.get(id);
        if (!a || a.role === 'owner') return false;
        return admins.delete(id);
      },
    },

    allocations: {
      async createPending(input) {
        const existingId = byRequestKey.get(input.requestKey);
        if (existingId) return { created: false, allocation: clone(allocations.get(existingId)!) };
        const a: Allocation = {
          id: randomUUID(),
          ...input,
          allocated: 0,
          payout: null,
          numbers: [],
          status: 'pending',
          error: null,
          otpOverrideUsed: false,
          createdAt: now(),
          completedAt: null,
        };
        allocations.set(a.id, a);
        byRequestKey.set(a.requestKey, a.id);
        return { created: true, allocation: clone(a) };
      },
      async succeed(id, p) {
        const a = allocations.get(id)!;
        Object.assign(a, { ...p, rangeId: p.rangeId ?? a.rangeId, status: 'succeeded', completedAt: now() });
        return clone(a);
      },
      async fail(id, error) {
        const a = allocations.get(id)!;
        Object.assign(a, { status: 'failed', error, completedAt: now() });
        return clone(a);
      },
      async get(id) {
        const a = allocations.get(id);
        return a ? clone(a) : null;
      },
      async findByRequestKey(key) {
        const id = byRequestKey.get(key);
        return id ? clone(allocations.get(id)!) : null;
      },
      async latestSucceeded(clientId, opts) {
        const rows = [...allocations.values()].filter(
          (a) =>
            a.clientId === clientId &&
            a.status === 'succeeded' &&
            a.allocated > 0 &&
            (opts?.includeDryRun || a.source !== 'dry_run'),
        );
        const r = latest(rows);
        return r ? clone(r) : null;
      },
      async latestForTelegramUser(id) {
        const r = latest([...allocations.values()].filter((a) => a.telegramUserId === id && a.status === 'succeeded' && a.allocated > 0));
        return r ? clone(r) : null;
      },
      async importPanelAllocation(input) {
        const key = `panel:${input.clientId}:${input.allocatedAt.toISOString()}`;
        const existingId = byRequestKey.get(key);
        if (existingId) return clone(allocations.get(existingId)!);
        const a: Allocation = {
          id: randomUUID(),
          requestKey: key,
          telegramUserId: null,
          clientId: input.clientId,
          clientUsername: input.clientUsername,
          rangeName: input.rangeName,
          rangeId: null,
          requested: input.numbers.length,
          allocated: input.numbers.length,
          payout: null,
          numbers: [...input.numbers],
          status: 'succeeded',
          source: 'panel_import',
          error: null,
          otpOverrideUsed: false,
          createdAt: input.allocatedAt,
          completedAt: input.allocatedAt,
        };
        allocations.set(a.id, a);
        byRequestKey.set(key, a.id);
        return clone(a);
      },
      async countSucceeded(clientId) {
        return [...allocations.values()].filter((a) => a.clientId === clientId && a.status === 'succeeded' && a.source === 'bot').length;
      },
      async listAllocatedNumbers(opts) {
        const seen = new Set<string>();
        for (const a of allocations.values()) {
          if (a.status !== 'succeeded' || a.allocated <= 0) continue;
          if (opts?.source && a.source !== opts.source) continue;
          if (opts?.rangeId !== undefined && a.rangeId !== opts.rangeId) continue;
          for (const n of a.numbers) seen.add(n);
        }
        return [...seen];
      },
      async failStalePending(olderThan) {
        let count = 0;
        for (const a of allocations.values()) {
          if (a.status === 'pending' && a.createdAt < olderThan) {
            Object.assign(a, { status: 'failed', error: 'interrupted', completedAt: now() });
            count++;
          }
        }
        return count;
      },
    },

    sms: {
      async record(e) {
        if (sms.has(e.dedupeKey)) return false;
        sms.set(e.dedupeKey, { clientId: e.clientId, number: e.number, receivedAt: e.receivedAt });
        return true;
      },
      async countForNumbers(clientId, numbers, since) {
        const set = new Set(numbers);
        return [...sms.values()].filter((e) => e.clientId === clientId && set.has(e.number) && e.receivedAt >= since).length;
      },
    },

    otpChannels: {
      async get(chatId) {
        const c = otpChannels.get(chatId);
        return c ? clone(c) : null;
      },
      async listActive() {
        return [...otpChannels.values()].filter((c) => c.isActive).map(clone);
      },
      async listAll() {
        return [...otpChannels.values()].map(clone);
      },
      async upsert(input) {
        const t = now();
        const prev = otpChannels.get(input.chatId);
        const row: OtpChannel = {
          chatId: input.chatId,
          title: input.title,
          addedBy: input.addedBy,
          isActive: input.isActive,
          createdAt: prev?.createdAt ?? t,
          updatedAt: t,
        };
        otpChannels.set(input.chatId, row);
        return clone(row);
      },
      async setActive(chatId, isActive) {
        const c = otpChannels.get(chatId);
        if (!c) return null;
        c.isActive = isActive;
        c.updatedAt = now();
        return clone(c);
      },
    },

    otpMessages: {
      async record(input) {
        const existing = otpMessages.get(input.msgKey);
        if (existing) return { created: false, message: clone(existing) };
        const message: OtpMessage = {
          msgKey: input.msgKey,
          number: input.number,
          sender: input.sender,
          clientId: input.clientId,
          receivedAt: input.receivedAt,
          posted: false,
          createdAt: now(),
        };
        otpMessages.set(input.msgKey, message);
        return { created: true, message: clone(message) };
      },
      async markPosted(msgKey) {
        const m = otpMessages.get(msgKey);
        if (m) m.posted = true;
      },
      async cleanup(olderThan) {
        let n = 0;
        for (const [k, m] of otpMessages) {
          if (m.createdAt < olderThan) {
            otpMessages.delete(k);
            n++;
          }
        }
        return n;
      },
      async countPostedSince(since) {
        return [...otpMessages.values()].filter((m) => m.posted && m.createdAt >= since).length;
      },
    },

    audit: {
      async log(e) {
        audit.push({ ...clone(e), id: audit.length + 1, createdAt: now() });
      },
      async list({ offset, limit }) {
        const rows = [...audit].reverse();
        return { items: rows.slice(offset, offset + limit).map(clone), total: rows.length };
      },
    },

    close: async () => undefined,
  };
}
