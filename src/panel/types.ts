/** A client (sub-account) of the agent on the Blue SMS panel. */
export interface PanelClient {
  id: number;
  username: string;
  active: boolean;
  lastLogin: string | null;
}

/** One phone number owned by the agent. `clientId === 0` means unallocated / available. */
export interface PanelNumber {
  id: number;
  rangeName: string;
  number: string;
  /** What the platform pays the agent per SMS on this number. */
  agentPayout: number;
  clientId: number;
  clientPayout: number;
  rangeId?: number;
}

/** Unallocated stock of one range, as seen by the agent. */
export interface RangeStock {
  rangeName: string;
  available: number;
  /** Highest agent payout observed in the range; client payout must not exceed it. */
  agentPayout: number;
}

/** One of the agent's own ranges (the ones it can allocate from). */
export interface RangeInfo {
  id: number;
  name: string;
  prefix: string;
  freeCount?: number;
  /** Agent payout keyed by payment term (e.g. "7/1"). */
  agentPayouts?: Record<string, number>;
}

export interface AllocateNumbersInput {
  clientId: number;
  /** Panel range id (required for web bulk-allocations; ignored by Agent API number_ids path). */
  rangeId: number;
  /** Client price per SMS charged on the allocation (`client_price_per_sms` on the panel). */
  payout: number;
  /** Blue SMS payment term string, e.g. "7/1". */
  payterm: string;
  numbers: Array<Pick<PanelNumber, 'id' | 'number'>>;
  notes?: string;
}

export interface AllocationResult {
  /** Normalised count of numbers assigned (from created_count / assigned / updated). */
  totalUpdated: number;
  assignmentIds?: number[];
  /** MSISDNs known to have been assigned (e.g. from web bulk-allocation download). */
  numbers?: string[];
  raw?: Record<string, unknown>;
}

export interface SmsRecord {
  /** Panel timestamp converted to a JS Date. */
  receivedAt: Date;
  rangeName: string;
  number: string;
  cli: string;
  clientUsername: string;
  body?: string;
  extractedCode?: string | null;
  id?: number | string;
}

export interface BulkAllocationRecord {
  allocatedAt: Date;
  clientUsername: string;
  numbers: string[];
  rangeName: string | null;
}

export type CredentialCheck =
  | { ok: true; portal: 'client'; userId: number }
  | { ok: false; reason: 'invalid' | 'not_client' | 'throttled' | 'busy' };

/**
 * Everything the bot needs from Blue SMS. The domain layer depends only on this interface.
 */
export interface TempNumbersGateway {
  findClientByUsername(username: string): Promise<PanelClient | null>;
  findClientById(id: number): Promise<PanelClient | null>;
  listClients(): Promise<PanelClient[]>;

  /** Unallocated stock grouped by range (only ranges with at least one free number). */
  listStock(): Promise<RangeStock[]>;
  /** All of the agent's ranges, with their panel IDs (includes ranges that are out of stock). */
  listAgentRanges(): Promise<RangeInfo[]>;
  /** Drops cached ranges/stock (admin "Refresh"). */
  refresh(): void;
  /** Confirms the agent can still log in to the panel (periodic heartbeat). */
  checkPanel(): Promise<void>;
  resolveRange(rangeName: string): Promise<RangeInfo | null>;
  getUnallocatedNumbers(rangeId: number, limit: number): Promise<PanelNumber[]>;
  getClientNumbers(clientId: number, rangeId?: number): Promise<PanelNumber[]>;
  allocateNumbers(input: AllocateNumbersInput): Promise<AllocationResult>;

  verifyClientCredentials(username: string, password: string): Promise<CredentialCheck>;

  /** SMS received by a client since `since` (panel CDR / messages). */
  listClientSms(clientId: number, since: Date): Promise<SmsRecord[]>;
  /** Recent SMS across the agent (OTP poll fallback). */
  listRecentSms(opts?: { pageSize?: number; since?: Date }): Promise<SmsRecord[]>;
  /** Latest bulk allocation made to a client on the panel (optional; may return null). */
  latestBulkAllocation(clientUsername: string): Promise<BulkAllocationRecord | null>;
}
