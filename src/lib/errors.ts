/**
 * Every failure a Telegram user or admin can see is one of these codes. Handlers map codes to
 * friendly messages; anything else is treated as an unexpected error, logged, and shown generically.
 */
export type ErrorCode =
  | 'NOT_LINKED'
  | 'INVALID_CREDENTIALS'
  | 'NOT_A_CLIENT'
  | 'CLIENT_INACTIVE'
  | 'LOGIN_THROTTLED'
  | 'PANEL_BUSY'
  | 'BACKEND_UNAVAILABLE'
  | 'BACKEND_TIMEOUT'
  | 'RANGE_UNAVAILABLE'
  | 'RANGE_EXHAUSTED'
  | 'OTP_RESTRICTED'
  | 'USER_SUSPENDED'
  | 'BOT_DISABLED'
  | 'GROUP_NOT_ALLOWED'
  | 'DM_UNAVAILABLE'
  | 'INVALID_PAYOUT'
  | 'INVALID_NUMBER_LIMIT'
  | 'INVALID_INPUT'
  | 'PERMISSION_DENIED'
  | 'DUPLICATE_REQUEST'
  | 'RATE_LIMITED'
  | 'SESSION_EXPIRED'
  | 'ALLOCATION_FAILED'
  | 'PAYOUT_MISCONFIGURED'
  | 'NOT_FOUND';

export class DomainError extends Error {
  constructor(
    readonly code: ErrorCode,
    message?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = 'DomainError';
  }
}

export const isDomainError = (e: unknown, code?: ErrorCode): e is DomainError =>
  e instanceof DomainError && (code === undefined || e.code === code);

/** Errors raised by the Blue SMS panel integration. */
export class PanelError extends Error {
  constructor(
    message: string,
    readonly kind: 'unavailable' | 'timeout' | 'auth' | 'protocol' | 'throttled' | 'busy',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PanelError';
  }

  toDomain(): DomainError {
    if (this.kind === 'timeout') return new DomainError('BACKEND_TIMEOUT', this.message);
    if (this.kind === 'throttled') return new DomainError('LOGIN_THROTTLED', this.message);
    if (this.kind === 'busy' || this.status === 429) {
      // Never map panel 429 / busy into a fake per-user 1-minute cooldown.
      return new DomainError('PANEL_BUSY', this.message, { status: this.status });
    }
    return new DomainError('BACKEND_UNAVAILABLE', this.message);
  }
}
