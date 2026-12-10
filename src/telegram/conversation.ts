import type { Coordination } from '../infra/coordination.js';

/** Multi-step input a user is in the middle of. Never contains secrets (passwords are not persisted). */
export type ConversationState =
  | { kind: 'link_username' }
  | { kind: 'link_password'; username: string }
  | { kind: 'admin_search' }
  | { kind: 'admin_number_limit' }
  | { kind: 'admin_client_limit'; telegramUserId: number }
  | { kind: 'admin_add_admin' }
  | { kind: 'confirm_number_limit'; value: number }
  // 💰 Payout
  | { kind: 'payout_menu' }
  | { kind: 'payout_all_input' }
  | { kind: 'payout_range_select'; page: number }
  | { kind: 'payout_range_input'; rangeId: number; from: 'payout' | 'ranges' }
  | { kind: 'payout_rule_input' }
  // 🔐 OTP Limit
  | { kind: 'otp_menu' }
  | { kind: 'otp_limit_input' }
  | { kind: 'otp_remove_all_confirm' }
  | { kind: 'otp_remove_client_select'; page: number; query: string | null }
  | { kind: 'otp_remove_client_confirm'; clientId: number; page: number; query: string | null };

export const CONVERSATION_TTL_MS = 10 * 60_000;
export const LINK_TTL_MS = 5 * 60_000;

/** Conversation state per (bot, user), stored with an expiry in Redis. */
export class Conversations {
  constructor(
    private readonly coord: Coordination,
    private readonly scope: string,
  ) {}

  private key(userId: number) {
    return `conv:${this.scope}:${userId}`;
  }

  get(userId: number): Promise<ConversationState | null> {
    return this.coord.getJson<ConversationState>(this.key(userId));
  }

  set(userId: number, state: ConversationState, ttlMs = CONVERSATION_TTL_MS): Promise<void> {
    return this.coord.setJson(this.key(userId), state, ttlMs);
  }

  clear(userId: number): Promise<void> {
    return this.coord.del(this.key(userId));
  }
}
