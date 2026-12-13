import { createHash } from 'node:crypto';

/** Stable idempotency key for one SMS (webhook retries / double delivery). Body is hashed, never stored. */
export function otpMessageKey(input: {
  receivedAt: Date;
  number: string;
  sender: string;
  body: string;
}): string {
  const raw = `${input.receivedAt.toISOString()}|${input.number}|${input.sender}|${input.body}`;
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}
