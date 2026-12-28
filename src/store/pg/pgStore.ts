import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type {
  AccountRepo,
  AdminRepo,
  Allocation,
  AllocationRepo,
  AuditEntry,
  AuditRepo,
  ClientOverride,
  GroupRepo,
  OtpChannel,
  OtpChannelRepo,
  OtpMessage,
  OtpMessageRepo,
  OverrideRepo,
  RangeConfig,
  RangeConfigRepo,
  Settings,
  SettingsRepo,
  SmsRepo,
  Store,
  TelegramAccount,
  TelegramAdmin,
  TelegramGroup,
} from '../types.js';

// BIGINT (Telegram IDs) and NUMERIC (payouts) arrive as strings by default.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

type Row = Record<string, unknown>;
type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

const d = (v: unknown): Date => v as Date;
const dn = (v: unknown): Date | null => (v as Date | null) ?? null;
const n = (v: unknown): number => Number(v);
const nn = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const s = (v: unknown): string => String(v);
const sn = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

const toAccount = (r: Row): TelegramAccount => ({
  telegramUserId: n(r.telegram_user_id),
  telegramUsername: sn(r.telegram_username),
  clientId: n(r.client_id),
  clientUsername: s(r.client_username),
  status: r.status as TelegramAccount['status'],
  linkedAt: d(r.linked_at),
  lastUsedAt: dn(r.last_used_at),
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toOverride = (r: Row): ClientOverride => ({
  clientId: n(r.client_id),
  numberLimit: nn(r.number_limit),
  otpOverride: r.otp_override as ClientOverride['otpOverride'],
  updatedAt: d(r.updated_at),
  updatedBy: nn(r.updated_by),
});

const toRange = (r: Row): RangeConfig => ({
  rangeName: s(r.range_name),
  enabled: Boolean(r.enabled),
  payout: nn(r.payout),
  updatedAt: d(r.updated_at),
});

const toGroup = (r: Row): TelegramGroup => ({
  chatId: n(r.chat_id),
  title: s(r.title),
  enabled: Boolean(r.enabled),
  addedBy: nn(r.added_by),
  createdAt: d(r.created_at),
});

const toAdmin = (r: Row): TelegramAdmin => ({
  telegramUserId: n(r.telegram_user_id),
  username: sn(r.username),
  role: r.role as TelegramAdmin['role'],
  addedBy: nn(r.added_by),
  createdAt: d(r.created_at),
});

const toAllocation = (r: Row): Allocation => ({
  id: s(r.id),
  requestKey: s(r.request_key),
  telegramUserId: nn(r.telegram_user_id),
  clientId: n(r.client_id),
  clientUsername: s(r.client_username),
  rangeName: sn(r.range_name),
  rangeId: nn(r.range_id),
  requested: n(r.requested),
  allocated: n(r.allocated),
  payout: nn(r.payout),
  numbers: (r.numbers as string[]) ?? [],
  status: r.status as Allocation['status'],
  source: r.source as Allocation['source'],
  error: sn(r.error),
  otpOverrideUsed: Boolean(r.otp_override_used),
  createdAt: d(r.created_at),
  completedAt: dn(r.completed_at),
});

const toAudit = (r: Row): AuditEntry => ({
  id: n(r.id),
  actorTelegramId: nn(r.actor_telegram_id),
  actorName: sn(r.actor_name),
  action: s(r.action),
  target: sn(r.target),
  before: r.before ?? null,
  after: r.after ?? null,
  createdAt: d(r.created_at),
});

async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const one = async (q: Queryable, text: string, values: unknown[] = []): Promise<Row | null> =>
  ((await q.query(text, values)).rows[0] as Row | undefined) ?? null;
const many = async (q: Queryable, text: string, values: unknown[] = []): Promise<Row[]> =>
  (await q.query(text, values)).rows as Row[];

export function createPgStore(pool: pg.Pool): Store {
  const accounts: AccountRepo = {
    async findByTelegramId(id) {
      const r = await one(pool, 'SELECT * FROM telegram_accounts WHERE telegram_user_id = $1', [id]);
      return r ? toAccount(r) : null;
    },
    async findActiveByClientId(clientId) {
      const r = await one(pool, `SELECT * FROM telegram_accounts WHERE client_id = $1 AND status = 'active'`, [clientId]);
      return r ? toAccount(r) : null;
    },
    async listByClientId(clientId) {
      return (await many(pool, 'SELECT * FROM telegram_accounts WHERE client_id = $1 ORDER BY updated_at DESC', [clientId])).map(toAccount);
    },
    link(input) {
      return tx(pool, async (c) => {
        // Serialise links for the same client so the partial unique index never trips.
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`link:${input.clientId}`]);
        const displaced = (
          await many(
            c,
            `UPDATE telegram_accounts SET status = 'unlinked', updated_at = now()
              WHERE client_id = $1 AND status = 'active' AND telegram_user_id <> $2 RETURNING *`,
            [input.clientId, input.telegramUserId],
          )
        ).map(toAccount);
        const row = await one(
          c,
          `INSERT INTO telegram_accounts (telegram_user_id, telegram_username, client_id, client_username, status, linked_at)
           VALUES ($1, $2, $3, $4, 'active', now())
           ON CONFLICT (telegram_user_id) DO UPDATE SET
             telegram_username = EXCLUDED.telegram_username, client_id = EXCLUDED.client_id,
             client_username = EXCLUDED.client_username, status = 'active', linked_at = now(), updated_at = now()
           RETURNING *`,
          [input.telegramUserId, input.telegramUsername, input.clientId, input.clientUsername],
        );
        return { account: toAccount(row!), displaced };
      });
    },
    async setStatus(id, status) {
      const r = await one(
        pool,
        'UPDATE telegram_accounts SET status = $2, updated_at = now() WHERE telegram_user_id = $1 RETURNING *',
        [id, status],
      );
      return r ? toAccount(r) : null;
    },
    async touch(id, username) {
      await pool.query(
        'UPDATE telegram_accounts SET last_used_at = now(), telegram_username = COALESCE($2, telegram_username) WHERE telegram_user_id = $1',
        [id, username],
      );
    },
    async list({ offset, limit, status }) {
      const where = status ? 'WHERE status = $3' : '';
      const params: unknown[] = [limit, offset];
      if (status) params.push(status);
      const rows = await many(pool, `SELECT * FROM telegram_accounts ${where} ORDER BY lower(client_username) LIMIT $1 OFFSET $2`, params);
      return { items: rows.map(toAccount), total: await accounts.count(status) };
    },
    async count(status) {
      const r = status
        ? await one(pool, 'SELECT count(*)::int AS c FROM telegram_accounts WHERE status = $1', [status])
        : await one(pool, 'SELECT count(*)::int AS c FROM telegram_accounts');
      return n(r?.c ?? 0);
    },
    async search(query, limit) {
      const q = query.trim().replace(/^@/, '');
      const asNum = /^\d+$/.test(q) ? Number(q) : null;
      const rows = await many(
        pool,
        `SELECT * FROM telegram_accounts
          WHERE ($1::bigint IS NOT NULL AND (telegram_user_id = $1 OR client_id = $1))
             OR lower(client_username) LIKE lower($2) OR lower(telegram_username) LIKE lower($2)
          ORDER BY (status = 'active') DESC, lower(client_username) LIMIT $3`,
        [asNum, `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`, limit],
      );
      return rows.map(toAccount);
    },
  };

  const overrides: OverrideRepo = {
    async get(clientId) {
      const r = await one(pool, 'SELECT * FROM client_overrides WHERE client_id = $1', [clientId]);
      return r ? toOverride(r) : null;
    },
    async upsert(clientId, patch, by) {
      const r = await one(
        pool,
        `INSERT INTO client_overrides (client_id, number_limit, otp_override, updated_by)
         VALUES ($1, $2, COALESCE($3, 'none'), $4)
         ON CONFLICT (client_id) DO UPDATE SET
           number_limit = CASE WHEN $5 THEN EXCLUDED.number_limit ELSE client_overrides.number_limit END,
           otp_override = COALESCE($3, client_overrides.otp_override),
           updated_by = $4, updated_at = now()
         RETURNING *`,
        [clientId, patch.numberLimit ?? null, patch.otpOverride ?? null, by, 'numberLimit' in patch],
      );
      return toOverride(r!);
    },
    async consumeOnceOverride(clientId) {
      const r = await one(
        pool,
        `UPDATE client_overrides SET otp_override = 'none', updated_at = now()
          WHERE client_id = $1 AND otp_override = 'once' RETURNING client_id`,
        [clientId],
      );
      return r !== null;
    },
    async countNumberLimitOverrides() {
      return n((await one(pool, 'SELECT count(*)::int AS c FROM client_overrides WHERE number_limit IS NOT NULL'))?.c ?? 0);
    },
    async countOtpOverrides() {
      return n((await one(pool, `SELECT count(*)::int AS c FROM client_overrides WHERE otp_override <> 'none'`))?.c ?? 0);
    },
  };

  const settings: SettingsRepo = {
    async get() {
      const rows = await many(pool, 'SELECT key, value FROM settings');
      const map = Object.fromEntries(rows.map((r) => [s(r.key), r.value]));
      return {
        botEnabled: Boolean(map.botEnabled ?? false),
        numbersPerAdd: Number(map.numbersPerAdd ?? 40),
        otpGate: Number(map.otpGate ?? 20),
        defaultPayout: Number(map.defaultPayout ?? 0),
        otpUnlockAllAt: typeof map.otpUnlockAllAt === 'string' ? map.otpUnlockAllAt : null,
        payoutRules: Array.isArray(map.payoutRules)
          ? (map.payoutRules as Array<Record<string, unknown>>).map((r) => ({ agentPayout: Number(r.agentPayout), clientPayout: Number(r.clientPayout) }))
          : [],
      } satisfies Settings;
    },
    async update(patch) {
      await tx(pool, async (c) => {
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) continue;
          await c.query(
            `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
            [key, JSON.stringify(value)],
          );
        }
      });
      return settings.get();
    },
    async seed(defaults) {
      for (const [key, value] of Object.entries(defaults)) {
        await pool.query('INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING', [
          key,
          JSON.stringify(value),
        ]);
      }
    },
  };

  const ranges: RangeConfigRepo = {
    async get(name) {
      const r = await one(pool, 'SELECT * FROM range_configs WHERE range_name = $1', [name]);
      return r ? toRange(r) : null;
    },
    async list() {
      return (await many(pool, 'SELECT * FROM range_configs ORDER BY range_name')).map(toRange);
    },
    async upsert(name, patch) {
      const r = await one(
        pool,
        `INSERT INTO range_configs (range_name, enabled, payout) VALUES ($1, COALESCE($2, true), $3)
         ON CONFLICT (range_name) DO UPDATE SET
           enabled = COALESCE($2, range_configs.enabled),
           payout = CASE WHEN $4 THEN EXCLUDED.payout ELSE range_configs.payout END,
           updated_at = now()
         RETURNING *`,
        [name, patch.enabled ?? null, patch.payout ?? null, 'payout' in patch],
      );
      return toRange(r!);
    },
  };

  const groups: GroupRepo = {
    async get(chatId) {
      const r = await one(pool, 'SELECT * FROM telegram_groups WHERE chat_id = $1', [chatId]);
      return r ? toGroup(r) : null;
    },
    async list() {
      return (await many(pool, 'SELECT * FROM telegram_groups ORDER BY created_at')).map(toGroup);
    },
    async upsert(g) {
      const r = await one(
        pool,
        `INSERT INTO telegram_groups (chat_id, title, enabled, added_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (chat_id) DO UPDATE SET title = EXCLUDED.title, enabled = EXCLUDED.enabled
         RETURNING *`,
        [g.chatId, g.title, g.enabled, g.addedBy],
      );
      return toGroup(r!);
    },
    async remove(chatId) {
      return ((await pool.query('DELETE FROM telegram_groups WHERE chat_id = $1', [chatId])).rowCount ?? 0) > 0;
    },
  };

  const admins: AdminRepo = {
    async get(id) {
      const r = await one(pool, 'SELECT * FROM telegram_admins WHERE telegram_user_id = $1', [id]);
      return r ? toAdmin(r) : null;
    },
    async list() {
      return (await many(pool, `SELECT * FROM telegram_admins ORDER BY (role = 'owner') DESC, created_at`)).map(toAdmin);
    },
    async upsert(a) {
      const r = await one(
        pool,
        `INSERT INTO telegram_admins (telegram_user_id, username, role, added_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (telegram_user_id) DO UPDATE SET username = COALESCE(EXCLUDED.username, telegram_admins.username), role = EXCLUDED.role
         RETURNING *`,
        [a.telegramUserId, a.username, a.role, a.addedBy],
      );
      return toAdmin(r!);
    },
    async remove(id) {
      return ((await pool.query(`DELETE FROM telegram_admins WHERE telegram_user_id = $1 AND role <> 'owner'`, [id])).rowCount ?? 0) > 0;
    },
  };

  const allocations: AllocationRepo = {
    async createPending(input) {
      const inserted = await one(
        pool,
        `INSERT INTO allocations (id, request_key, telegram_user_id, client_id, client_username, range_name, range_id, requested, status, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
         ON CONFLICT (request_key) DO NOTHING RETURNING *`,
        [randomUUID(), input.requestKey, input.telegramUserId, input.clientId, input.clientUsername, input.rangeName, input.rangeId, input.requested, input.source],
      );
      if (inserted) return { created: true, allocation: toAllocation(inserted) };
      const existing = await one(pool, 'SELECT * FROM allocations WHERE request_key = $1', [input.requestKey]);
      return { created: false, allocation: toAllocation(existing!) };
    },
    async succeed(id, p) {
      const r = await one(
        pool,
        `UPDATE allocations SET status = 'succeeded', allocated = $2, numbers = $3, payout = $4, range_id = COALESCE($5, range_id),
                otp_override_used = $6, completed_at = now()
          WHERE id = $1 RETURNING *`,
        [id, p.allocated, p.numbers, p.payout, p.rangeId, p.otpOverrideUsed],
      );
      return toAllocation(r!);
    },
    async fail(id, error) {
      const r = await one(
        pool,
        `UPDATE allocations SET status = 'failed', error = $2, completed_at = now() WHERE id = $1 RETURNING *`,
        [id, error],
      );
      return toAllocation(r!);
    },
    async get(id) {
      const r = await one(pool, 'SELECT * FROM allocations WHERE id = $1', [id]);
      return r ? toAllocation(r) : null;
    },
    async findByRequestKey(key) {
      const r = await one(pool, 'SELECT * FROM allocations WHERE request_key = $1', [key]);
      return r ? toAllocation(r) : null;
    },
    async latestSucceeded(clientId, opts) {
      const r = await one(
        pool,
        `SELECT * FROM allocations WHERE client_id = $1 AND status = 'succeeded' AND allocated > 0
            AND ($2 OR source <> 'dry_run')
          ORDER BY completed_at DESC LIMIT 1`,
        [clientId, opts?.includeDryRun ?? false],
      );
      return r ? toAllocation(r) : null;
    },
    async latestForTelegramUser(id) {
      const r = await one(
        pool,
        `SELECT * FROM allocations WHERE telegram_user_id = $1 AND status = 'succeeded' AND allocated > 0
          ORDER BY completed_at DESC LIMIT 1`,
        [id],
      );
      return r ? toAllocation(r) : null;
    },
    async importPanelAllocation(input) {
      const key = `panel:${input.clientId}:${input.allocatedAt.toISOString()}`;
      const r = await one(
        pool,
        `INSERT INTO allocations (id, request_key, client_id, client_username, range_name, requested, allocated, numbers, status, source, created_at, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 'succeeded', 'panel_import', $8, $8)
         ON CONFLICT (request_key) DO UPDATE SET request_key = EXCLUDED.request_key RETURNING *`,
        [randomUUID(), key, input.clientId, input.clientUsername, input.rangeName, input.numbers.length, input.numbers, input.allocatedAt],
      );
      return toAllocation(r!);
    },
    async countSucceeded(clientId) {
      return n(
        (await one(pool, `SELECT count(*)::int AS c FROM allocations WHERE client_id = $1 AND status = 'succeeded' AND source = 'bot'`, [clientId]))
          ?.c ?? 0,
      );
    },
    async listAllocatedNumbers(opts) {
      const rows = await pool.query<{ number: string }>(
        `SELECT DISTINCT unnest(numbers) AS number
           FROM allocations
          WHERE status = 'succeeded' AND allocated > 0
            AND ($1::text IS NULL OR source = $1)
            AND ($2::int IS NULL OR range_id = $2)`,
        [opts?.source ?? null, opts?.rangeId ?? null],
      );
      return rows.rows.map((r) => r.number);
    },
    async failStalePending(olderThan) {
      const res = await pool.query(
        `UPDATE allocations SET status = 'failed', error = 'interrupted', completed_at = now()
          WHERE status = 'pending' AND created_at < $1`,
        [olderThan],
      );
      return res.rowCount ?? 0;
    },
  };

  const sms: SmsRepo = {
    async record(e) {
      const res = await pool.query(
        `INSERT INTO sms_events (dedupe_key, client_id, number, received_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [e.dedupeKey, e.clientId, e.number, e.receivedAt],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async countForNumbers(clientId, numbers, since) {
      if (numbers.length === 0) return 0;
      return n(
        (
          await one(
            pool,
            'SELECT count(*)::int AS c FROM sms_events WHERE client_id = $1 AND number = ANY($2) AND received_at >= $3',
            [clientId, numbers, since],
          )
        )?.c ?? 0,
      );
    },
  };

  const toOtpChannel = (r: Row): OtpChannel => ({
    chatId: n(r.chat_id),
    title: sn(r.title),
    addedBy: n(r.added_by),
    isActive: Boolean(r.is_active),
    createdAt: d(r.created_at),
    updatedAt: d(r.updated_at),
  });

  const toOtpMessage = (r: Row): OtpMessage => ({
    msgKey: s(r.msg_key),
    number: s(r.number),
    sender: s(r.sender),
    clientId: nn(r.client_id),
    receivedAt: d(r.received_at),
    posted: Boolean(r.posted),
    createdAt: d(r.created_at),
  });

  const otpChannels: OtpChannelRepo = {
    async get(chatId) {
      const r = await one(pool, 'SELECT * FROM otp_channels WHERE chat_id = $1', [chatId]);
      return r ? toOtpChannel(r) : null;
    },
    async listActive() {
      return (await many(pool, 'SELECT * FROM otp_channels WHERE is_active = true ORDER BY created_at')).map(toOtpChannel);
    },
    async listAll() {
      return (await many(pool, 'SELECT * FROM otp_channels ORDER BY created_at')).map(toOtpChannel);
    },
    async upsert(input) {
      const r = await one(
        pool,
        `INSERT INTO otp_channels (chat_id, title, added_by, is_active)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (chat_id) DO UPDATE SET
           title = COALESCE(EXCLUDED.title, otp_channels.title),
           added_by = EXCLUDED.added_by,
           is_active = EXCLUDED.is_active,
           updated_at = now()
         RETURNING *`,
        [input.chatId, input.title, input.addedBy, input.isActive],
      );
      return toOtpChannel(r!);
    },
    async setActive(chatId, isActive) {
      const r = await one(
        pool,
        'UPDATE otp_channels SET is_active = $2, updated_at = now() WHERE chat_id = $1 RETURNING *',
        [chatId, isActive],
      );
      return r ? toOtpChannel(r) : null;
    },
  };

  const otpMessages: OtpMessageRepo = {
    async record(input) {
      const inserted = await one(
        pool,
        `INSERT INTO otp_messages (msg_key, number, sender, client_id, received_at, posted)
         VALUES ($1, $2, $3, $4, $5, false)
         ON CONFLICT (msg_key) DO NOTHING
         RETURNING *`,
        [input.msgKey, input.number, input.sender, input.clientId, input.receivedAt],
      );
      if (inserted) return { created: true, message: toOtpMessage(inserted) };
      const existing = await one(pool, 'SELECT * FROM otp_messages WHERE msg_key = $1', [input.msgKey]);
      return { created: false, message: toOtpMessage(existing!) };
    },
    async markPosted(msgKey) {
      await pool.query('UPDATE otp_messages SET posted = true WHERE msg_key = $1', [msgKey]);
    },
    async cleanup(olderThan) {
      const res = await pool.query('DELETE FROM otp_messages WHERE created_at < $1', [olderThan]);
      return res.rowCount ?? 0;
    },
    async countPostedSince(since) {
      return n((await one(pool, 'SELECT count(*)::int AS c FROM otp_messages WHERE posted AND created_at >= $1', [since]))?.c ?? 0);
    },
  };

  const audit: AuditRepo = {
    async log(e) {
      await pool.query(
        `INSERT INTO audit_logs (actor_telegram_id, actor_name, action, target, before, after) VALUES ($1, $2, $3, $4, $5, $6)`,
        [e.actorTelegramId, e.actorName, e.action, e.target, JSON.stringify(e.before ?? null), JSON.stringify(e.after ?? null)],
      );
    },
    async list({ offset, limit }) {
      const rows = await many(pool, 'SELECT * FROM audit_logs ORDER BY id DESC LIMIT $1 OFFSET $2', [limit, offset]);
      const total = n((await one(pool, 'SELECT count(*)::int AS c FROM audit_logs'))?.c ?? 0);
      return { items: rows.map(toAudit), total };
    },
  };

  return {
    accounts,
    overrides,
    settings,
    ranges,
    groups,
    admins,
    allocations,
    sms,
    otpChannels,
    otpMessages,
    audit,
    close: () => pool.end(),
  };
}
