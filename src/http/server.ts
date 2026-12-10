import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Services } from '../domain/services.js';
import type { Logger } from '../lib/logger.js';
import type { PanelStatus } from '../infra/panelMonitor.js';
import type { OtpForwardService } from '../otp/forward.js';
import type { PanelClock } from '../panel/time.js';

/**
 * Blue SMS Agent API webhook (`sms.accepted`) plus a tolerant shape for older/intSwitch-like
 * payloads so a misconfigured panel still delivers when possible.
 */
interface SmsWebhookPayload {
  event?: string;
  type?: string;
  clientId?: string | number;
  data?: Record<string, unknown>;
  // Flat / nested variants used by Blue SMS docs and probes
  number?: string;
  msisdn?: string;
  cli?: string;
  sender?: string;
  sms?: string;
  message?: string;
  body?: string;
  range_name?: string;
  message_at?: string;
  datetime?: string;
  client?: { id?: number; username?: string } | string | number;
  client_id?: number | string;
}

export interface HttpOptions {
  port: number;
  services: Services;
  logger: Logger;
  clock: PanelClock;
  webhookSecret?: string;
  agentId?: number;
  instanceId?: string;
  panelStatus?: () => PanelStatus;
  otpForward?: OtpForwardService | null;
}

const safeEqual = (a: string, b: string) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
};

function pickString(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function pickClientId(item: SmsWebhookPayload, data: Record<string, unknown>): number {
  // Prefer payload client fields. On intSwitch-shaped hooks, top-level clientId is the *agent* id.
  const nested = data.client;
  if (nested && typeof nested === 'object' && nested !== null && 'id' in nested) {
    return Number((nested as { id?: number }).id ?? 0);
  }
  if (nested !== undefined && nested !== null && nested !== '') {
    const n = Number(nested);
    if (Number.isFinite(n)) return n;
  }
  if (data.client_id !== undefined && data.client_id !== null && data.client_id !== '') {
    return Number(data.client_id);
  }
  if (typeof item.client === 'object' && item.client && 'id' in item.client) {
    return Number(item.client.id ?? 0);
  }
  if (item.client_id !== undefined) return Number(item.client_id);
  if (typeof item.client === 'number' || typeof item.client === 'string') return Number(item.client);
  return 0;
}

export function buildHttpServer(opts: HttpOptions): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024, trustProxy: true });
  const { services, logger, clock } = opts;

  app.get('/health', async () => {
    const settings = await services.settings.get();
    return {
      ok: true,
      service: 'blue-sms-bot',
      instance: opts.instanceId ?? null,
      mode: services.config.mode,
      botEnabled: settings.botEnabled,
      ownerClaimed: services.auth.ownerTelegramId !== null,
      panel: opts.panelStatus?.() ?? null,
      otpForwarder: Boolean(opts.otpForward),
    };
  });

  if (opts.webhookSecret) {
    const secret = opts.webhookSecret;
    app.post<{ Params: { secret: string } }>('/hooks/sms/:secret', async (req, reply) => {
      if (!safeEqual(req.params.secret, secret)) return reply.code(404).send();
      const items: SmsWebhookPayload[] = Array.isArray(req.body) ? req.body : [req.body as SmsWebhookPayload];
      let recorded = 0;
      let forwarded = 0;
      for (const item of items) {
        const data = (item?.data && typeof item.data === 'object' ? item.data : item) as Record<string, unknown>;
        const event = String(item.event ?? item.type ?? data.event ?? 'sms.accepted');
        if (event && !/sms/i.test(event) && !data.sms && !data.message && !item.sms) {
          logger.debug({ event }, 'Ignoring non-SMS webhook event');
          continue;
        }
        if (opts.agentId && item?.clientId !== undefined && Number(item.clientId) !== opts.agentId) {
          logger.warn({ clientId: item.clientId }, 'SMS webhook for an unexpected agent ignored');
          continue;
        }

        const number = pickString(data.num, data.number, data.msisdn, item.number, item.msisdn);
        const body = pickString(data.sms, data.message, data.body, item.sms, item.message, item.body);
        const cli = pickString(data.cli, data.sender, item.cli, item.sender) || 'unknown';
        const rangeName = pickString(data.range_name, data.rangeName, item.range_name) || null;
        const clientId = pickClientId(item, data);
        const whenRaw = pickString(data.message_at, data.datetime, data.delivered_at, item.message_at, item.datetime);
        const receivedAt = (whenRaw && clock.parse(whenRaw)) || new Date();

        if (!number) continue;

        if (clientId > 0) {
          if (await services.otp.recordWebhookSms({ clientId, number, receivedAt, cli })) {
            recorded++;
          }
        }

        if (opts.otpForward && body) {
          try {
            const result = await opts.otpForward.ingest({
              number,
              sender: cli,
              body,
              receivedAt,
              clientId: clientId > 0 ? clientId : null,
              rangeName,
            });
            if (result.posted > 0) forwarded++;
          } catch (err) {
            logger.warn({ err, number }, 'OTP forward after webhook failed');
          }
        }
      }
      return { ok: true, recorded, forwarded };
    });
  }

  return app;
}
