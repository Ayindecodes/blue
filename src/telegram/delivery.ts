import { GrammyError, InputFile, type Api } from 'grammy';
import type { Logger } from '../lib/logger.js';
import type { Allocation } from '../store/types.js';
import { T } from './texts.js';

export function numbersFile(allocation: Allocation, dryRun: boolean): InputFile {
  // One number per line, the same format as the panel's own .txt export.
  const body = allocation.numbers.join('\n') + '\n';
  const safeRange = (allocation.rangeName ?? 'numbers').replace(/[^A-Za-z0-9._-]+/g, '_');
  const name = `${dryRun ? 'DRYRUN_' : ''}${safeRange}_${allocation.allocated}.txt`;
  return new InputFile(Buffer.from(body, 'utf8'), name);
}

/** True when Telegram refused because the user never started / blocked the bot. */
export function isDmUnavailable(err: unknown): boolean {
  return (
    err instanceof GrammyError &&
    (err.error_code === 403 || (err.error_code === 400 && /chat not found|PEER_ID_INVALID|user not found/i.test(err.description)))
  );
}

/** DMs the numbers file. Returns false if the user cannot be messaged privately. */
export async function deliverNumbers(api: Api, userId: number, allocation: Allocation, dryRun: boolean, logger: Logger): Promise<boolean> {
  try {
    await api.sendDocument(userId, numbersFile(allocation, dryRun), {
      caption: T.fileCaption(allocation.rangeName ?? '—', allocation.allocated, dryRun),
      parse_mode: 'HTML',
    });
    return true;
  } catch (err) {
    if (isDmUnavailable(err)) return false;
    logger.error({ err, userId, allocationId: allocation.id }, 'Failed to deliver numbers file');
    return false;
  }
}
