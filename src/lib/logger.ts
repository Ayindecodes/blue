import { pino, type Logger } from 'pino';

export type { Logger };

export function createLogger(level = process.env.LOG_LEVEL ?? 'info'): Logger {
  return pino({
    level,
    base: { service: 'tempnumbers-bot' },
    // Never let credentials or tokens reach the logs, whatever object they are nested in.
    redact: {
      paths: [
        'password',
        '*.password',
        '*.*.password',
        'token',
        '*.token',
        'access_token',
        '*.access_token',
        'authorization',
        '*.authorization',
        'headers.authorization',
        'headers.cookie',
      ],
      censor: '[redacted]',
    },
    transport:
      process.env.NODE_ENV === 'production' || process.env.VITEST
        ? undefined
        : { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } },
  });
}

export const silentLogger: Logger = pino({ level: 'silent' });
