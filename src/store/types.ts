/**
 * Telegram-side state only. Everything about clients, ranges, numbers and allocations on the
 * panel stays on the panel; these records describe how Telegram maps onto it.
 */

export type LinkStatus = 'active' | 'unlinked' | 'suspended';

export interface TelegramAccount {
  telegramUserId: number;
  telegramUsername: string | null;
  clientId: number;
  clientUsername: string;
  status: LinkStatus;
  linkedAt: Date;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** `once` waives the OTP gate for the next allocation only; `always` exempts the client. */
export type OtpOverride = 'none' | 'once' | 'always';

export interface ClientOverride {
  clientId: number;
  numberLimit: number | null;
  otpOverride: OtpOverride;
  updatedAt: Date;
  updatedBy: number | null;
}

/** "Ranges that pay me `agentPayout` pay clients `clientPayout`." */
export interface PayoutRule {
  agentPayout: number;
  clientPayout: number;
}

export interface Settings {
  botEnabled: boolean;
  numbersPerAdd: number;
  otpGate: number;
  defaultPayout: number;
  /**
   * When an admin last chose "Remove OTP Limit for all" (ISO time). Every client whose previous
   * batch was allocated before this moment may take one more batch regardless of the OTP gate.
   */
  otpUnlockAllAt: string | null;
  /** Client payout by the agent's own payout for a range; used when a range has no payout of its own. */
  payoutRules: PayoutRule[];
}

/** Settings written on first start (the unlock timestamp is never seeded). */
export type SeedSettings = Omit<Settings, 'otpUnlockAllAt' | 'payoutRules'>;

export interface RangeConfig {
  rangeName: string;
  enabled: boolean;
  /** Client payout for this range; null = use the default payout. */
  payout: number | null;
  updatedAt: Date;
}

export interface TelegramGroup {
  chatId: number;
  title: string;
  enabled: boolean;
  addedBy: number | null;
  createdAt: Date;
}

export type AdminRole = 'owner' | 'admin';

export interface TelegramAdmin {
  telegramUserId: number;
  username: string | null;
  role: AdminRole;
  addedBy: number | null;
  createdAt: Date;
}

export type AllocationStatus = 'pending' | 'succeeded' | 'failed';
export type AllocationSource = 'bot' | 'dry_run' | 'panel_import';

export interface Allocation {
  id: string;
  requestKey: string;
  telegramUserId: number | null;
  clientId: number;
  clientUsername: string;
  rangeName: string | null;
  rangeId: number | null;
  requested: number;
  allocated: number;
  payout: number | null;
  numbers: string[];
  status: AllocationStatus;
  source: AllocationSource;
  error: string | null;
  otpOverrideUsed: boolean;
  createdAt: Date;
  completedAt: Date | null;
}

export interface NewAllocation {
  requestKey: string;
  telegramUserId: number | null;
  clientId: number;
  clientUsername: string;
  rangeName: string | null;
  rangeId: number | null;
  requested: number;
  source: AllocationSource;
}

export interface SmsEvent {
  dedupeKey: string;
  clientId: number;
  number: string;
  receivedAt: Date;
}

/** A Telegram group the OTP forwarder posts incoming SMS into. */
export interface OtpChannel {
  chatId: number;
  title: string | null;
  addedBy: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** One SMS seen for forwarding. Body is never stored — only a hash key for dedupe. */
export interface OtpMessage {
  msgKey: string;
  number: string;
  sender: string;
  clientId: number | null;
  receivedAt: Date;
  posted: boolean;
  createdAt: Date;
}

export interface AuditEntry {
  id: number;
  actorTelegramId: number | null;
  actorName: string | null;
  action: string;
  target: string | null;
  before: unknown;
  after: unknown;
  createdAt: Date;
}

export type NewAuditEntry = Omit<AuditEntry, 'id' | 'createdAt'>;

export interface Page<T> {
  items: T[];
  total: number;
}

export interface AccountRepo {
  findByTelegramId(telegramUserId: number): Promise<TelegramAccount | null>;
  findActiveByClientId(clientId: number): Promise<TelegramAccount | null>;
  listByClientId(clientId: number): Promise<TelegramAccount[]>;
  /**
   * Links a Telegram user to a client atomically. Any other active link for the same client
   * (or the same Telegram user) is moved to `unlinked`. Returns the accounts that were displaced.
   */
  link(input: {
    telegramUserId: number;
    telegramUsername: string | null;
    clientId: number;
    clientUsername: string;
  }): Promise<{ account: TelegramAccount; displaced: TelegramAccount[] }>;
  setStatus(telegramUserId: number, status: LinkStatus): Promise<TelegramAccount | null>;
  touch(telegramUserId: number, telegramUsername: string | null): Promise<void>;
  list(opts: { offset: number; limit: number; status?: LinkStatus }): Promise<Page<TelegramAccount>>;
  count(status?: LinkStatus): Promise<number>;
  /** Matches Telegram ID, Telegram @username, client ID or client username. */
  search(query: string, limit: number): Promise<TelegramAccount[]>;
}

export interface OverrideRepo {
  get(clientId: number): Promise<ClientOverride | null>;
  upsert(clientId: number, patch: Partial<Pick<ClientOverride, 'numberLimit' | 'otpOverride'>>, by: number | null): Promise<ClientOverride>;
  /** Atomically consumes a one-time OTP waiver; returns true when one was consumed. */
  consumeOnceOverride(clientId: number): Promise<boolean>;
  countNumberLimitOverrides(): Promise<number>;
  countOtpOverrides(): Promise<number>;
}

export interface SettingsRepo {
  get(): Promise<Settings>;
  update(patch: Partial<Settings>): Promise<Settings>;
  /** Writes defaults for keys that do not exist yet (first start). */
  seed(defaults: SeedSettings): Promise<void>;
}

export interface RangeConfigRepo {
  get(rangeName: string): Promise<RangeConfig | null>;
  list(): Promise<RangeConfig[]>;
  upsert(rangeName: string, patch: Partial<Pick<RangeConfig, 'enabled' | 'payout'>>): Promise<RangeConfig>;
}

export interface GroupRepo {
  get(chatId: number): Promise<TelegramGroup | null>;
  list(): Promise<TelegramGroup[]>;
  upsert(group: { chatId: number; title: string; enabled: boolean; addedBy: number | null }): Promise<TelegramGroup>;
  remove(chatId: number): Promise<boolean>;
}

export interface AdminRepo {
  get(telegramUserId: number): Promise<TelegramAdmin | null>;
  list(): Promise<TelegramAdmin[]>;
  upsert(admin: { telegramUserId: number; username: string | null; role: AdminRole; addedBy: number | null }): Promise<TelegramAdmin>;
  remove(telegramUserId: number): Promise<boolean>;
}

export interface AllocationRepo {
  /** Inserts a pending allocation; if `requestKey` already exists, returns the existing row instead. */
  createPending(input: NewAllocation): Promise<{ created: boolean; allocation: Allocation }>;
  succeed(id: string, patch: { allocated: number; numbers: string[]; payout: number | null; rangeId: number | null; otpOverrideUsed: boolean }): Promise<Allocation>;
  fail(id: string, error: string): Promise<Allocation>;
  get(id: string): Promise<Allocation | null>;
  findByRequestKey(requestKey: string): Promise<Allocation | null>;
  /** Latest succeeded allocation of the client, by `completedAt`, excluding dry runs. */
  latestSucceeded(clientId: number, opts?: { includeDryRun?: boolean }): Promise<Allocation | null>;
  /** Latest succeeded allocation delivered to a Telegram user (for re-sending the .txt). */
  latestForTelegramUser(telegramUserId: number): Promise<Allocation | null>;
  importPanelAllocation(input: { clientId: number; clientUsername: string; rangeName: string | null; numbers: string[]; allocatedAt: Date }): Promise<Allocation>;
  countSucceeded(clientId: number): Promise<number>;
  /** MSISDNs already handed out by succeeded allocations (used to keep dry-run batches unique). */
  listAllocatedNumbers(opts?: { source?: AllocationSource; rangeId?: number }): Promise<string[]>;
  /** Fails pending rows older than `olderThan` (crash recovery). Returns how many were failed. */
  failStalePending(olderThan: Date): Promise<number>;
}

export interface SmsRepo {
  /** Records an SMS event; returns false if it was already recorded. */
  record(event: SmsEvent): Promise<boolean>;
  countForNumbers(clientId: number, numbers: string[], since: Date): Promise<number>;
}

export interface OtpChannelRepo {
  get(chatId: number): Promise<OtpChannel | null>;
  listActive(): Promise<OtpChannel[]>;
  listAll(): Promise<OtpChannel[]>;
  upsert(input: { chatId: number; title: string | null; addedBy: number; isActive: boolean }): Promise<OtpChannel>;
  setActive(chatId: number, isActive: boolean): Promise<OtpChannel | null>;
}

export interface OtpMessageRepo {
  /**
   * Inserts a seen-SMS row. Returns `{ created: true }` when new, or `{ created: false, message }`
   * when `msgKey` already exists (idempotent across webhook retries).
   */
  record(input: {
    msgKey: string;
    number: string;
    sender: string;
    clientId: number | null;
    receivedAt: Date;
  }): Promise<{ created: boolean; message: OtpMessage }>;
  markPosted(msgKey: string): Promise<void>;
  /** Deletes rows older than `olderThan` (retention). Returns how many were removed. */
  cleanup(olderThan: Date): Promise<number>;
  countPostedSince(since: Date): Promise<number>;
}

export interface AuditRepo {
  log(entry: NewAuditEntry): Promise<void>;
  list(opts: { offset: number; limit: number }): Promise<Page<AuditEntry>>;
}

export interface Store {
  accounts: AccountRepo;
  overrides: OverrideRepo;
  settings: SettingsRepo;
  ranges: RangeConfigRepo;
  groups: GroupRepo;
  admins: AdminRepo;
  allocations: AllocationRepo;
  sms: SmsRepo;
  otpChannels: OtpChannelRepo;
  otpMessages: OtpMessageRepo;
  audit: AuditRepo;
  close(): Promise<void>;
}
