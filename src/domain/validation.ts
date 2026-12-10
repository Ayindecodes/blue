import { DomainError } from '../lib/errors.js';

/** Payouts are per-SMS USD amounts; the panel accepts 4 decimal places (step 0.0001). */
export const PAYOUT_MAX_DECIMALS = 4;
export const PAYOUT_MAX = 1;
export const NUMBER_LIMIT_MAX = 500;
export const OTP_GATE_MAX = 1000;

export function parsePayout(input: string): number {
  const text = input.trim().replace(',', '.');
  if (!/^\d*\.?\d+$/.test(text)) {
    throw new DomainError('INVALID_PAYOUT', 'Payout must be a number, for example 0.007');
  }
  const decimals = text.includes('.') ? text.split('.')[1]!.length : 0;
  if (decimals > PAYOUT_MAX_DECIMALS) {
    throw new DomainError('INVALID_PAYOUT', `Payout can have at most ${PAYOUT_MAX_DECIMALS} decimal places`);
  }
  const value = Number(text);
  if (!(value > 0) || value > PAYOUT_MAX) {
    throw new DomainError('INVALID_PAYOUT', `Payout must be greater than 0 and at most ${PAYOUT_MAX}`);
  }
  return value;
}

export function parseIntInRange(input: string, min: number, max: number, code: 'INVALID_NUMBER_LIMIT' | 'INVALID_INPUT'): number {
  const text = input.trim();
  if (!/^\d+$/.test(text)) throw new DomainError(code, `Send a whole number between ${min} and ${max}`);
  const value = Number(text);
  if (value < min || value > max) throw new DomainError(code, `Send a whole number between ${min} and ${max}`);
  return value;
}

export const parseNumberLimit = (input: string) => parseIntInRange(input, 1, NUMBER_LIMIT_MAX, 'INVALID_NUMBER_LIMIT');
export const parseOtpGate = (input: string) => parseIntInRange(input, 1, OTP_GATE_MAX, 'INVALID_INPUT');

/** Panel usernames: `^[A-Za-z0-9_]{6,15}$` for new accounts; older accounts may be shorter. */
export function normaliseUsername(input: string): string {
  const text = input.trim();
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(text)) {
    throw new DomainError('INVALID_INPUT', 'That does not look like a TempNumbers username');
  }
  return text;
}

export const formatPayout = (v: number): string => String(Number(v.toFixed(PAYOUT_MAX_DECIMALS)));
