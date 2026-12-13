import { isDomainError, type ErrorCode } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';
import { errorText } from './texts.js';

/** Maps any error to user-facing text; unexpected errors are logged (never shown). */
export function describeError(err: unknown, logger: Logger, context: Record<string, unknown> = {}): { code: ErrorCode | 'UNEXPECTED'; text: string } {
  if (isDomainError(err)) {
    return { code: err.code, text: errorText(err.code, { message: err.message, ...err.details }) };
  }
  logger.error({ err, ...context }, 'Unexpected error in Telegram handler');
  return { code: 'UNEXPECTED', text: errorText('UNEXPECTED') };
}
