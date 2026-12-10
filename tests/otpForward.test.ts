import { describe, expect, it } from 'vitest';
import { buildHttpServer } from '../src/http/server.js';
import { silentLogger } from '../src/lib/logger.js';
import { OtpChannelService } from '../src/otp/channels.js';
import { extractOtp, maskNumber, renderSms } from '../src/otp/format.js';
import { OtpForwardService } from '../src/otp/forward.js';
import { otpMessageKey } from '../src/otp/msgKey.js';
import type { TelegramPublisher } from '../src/otp/publisher.js';
import { PanelClock } from '../src/panel/time.js';
import { MemoryCoordination } from '../src/infra/coordination.js';
import { actor, linkedFixture, OWNER_ID, owner, setup } from './helpers/setup.js';
import { buildOtpBot } from '../src/otp/bot.js';
import { AuditService } from '../src/domain/audit.js';
import type { Update, UserFromGetMe } from 'grammy/types';

const SECRET = 'b'.repeat(32);

function fakePublisher(deliveredPerSend = true): TelegramPublisher & { texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    async publish(text: string) {
      texts.push(text);
      return deliveredPerSend ? 1 : 0;
    },
    async activeChatIds() {
      return [-1001];
    },
    async send(_chatId: number, text: string) {
      if (!deliveredPerSend) return false;
      texts.push(text);
      return true;
    },
  } as unknown as TelegramPublisher & { texts: string[] };
}

describe('OTP format', () => {
  it.each([
    ['Your confirmation code 146-752', '146-752'],
    ['Verification code 21936 NmyO8cE0cjK', '21936'],
    ['G-482913 is your Google verification code.', '482913'],
    ['Your OTP: 4821. Do not share.', '4821'],
    ['Username: 1832523111 Password: xTc6Rwq6 Do not share', null],
    ['Welcome to the service!', null],
  ])('extracts OTP from %j', (body, code) => {
    expect(extractOtp(body)).toBe(code);
  });

  it('masks numbers and renders Mediatel-shaped HTML without leaking the raw MSISDN', () => {
    expect(maskNumber('+2347012316670')).toBe('23470****16670');
    const text = renderSms(
      {
        number: '+2347012316670',
        sender: 'WhatsApp',
        body: 'Your confirmation code 146-752 <b>x</b>',
        receivedAt: new Date('2026-10-08T07:17:25Z'),
        rangeName: 'Nigeria-Smile-KM-10',
      },
      'Panel - Blue SMS',
    );
    expect(text).toContain('New SMS Received</b> 🇳🇬');
    expect(text).toContain('23470****16670');
    expect(text).toContain('OTP:</b> <code>146-752</code>');
    expect(text).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(text).toContain('Panel - Blue SMS');
    expect(text).not.toContain('+2347012316670');
  });
});

describe('OtpForwardService', () => {
  it('posts new SMS once and ignores duplicates / empty bodies', async () => {
    const { s } = await setup();
    const coord = new MemoryCoordination();
    const pub = fakePublisher();
    const fwd = new OtpForwardService(s.store, pub, silentLogger, 'Panel - Test', coord);
    await s.store.otpChannels.upsert({ chatId: -1001, title: 'OTP', addedBy: OWNER_ID, isActive: true });

    const at = new Date('2026-10-08T12:00:00Z');
    const sms = { number: '2347011111111', sender: 'Yandex', body: 'code 111-111', receivedAt: at, clientId: 82849 };
    const first = await fwd.ingest(sms);
    expect(first).toEqual({ accepted: true, created: true, posted: 1 });
    expect(pub.texts).toHaveLength(1);
    expect(pub.texts[0]).toContain('111-111');

    const second = await fwd.ingest(sms);
    expect(second).toEqual({ accepted: true, created: false, posted: 0 });
    expect(pub.texts).toHaveLength(1);

    expect(await fwd.ingest({ ...sms, body: '  ' })).toEqual({ accepted: false, created: false, posted: 0 });
    expect(otpMessageKey(sms)).toHaveLength(64);
  });

  it('retries publish when a prior attempt recorded the key but did not post', async () => {
    const { s } = await setup();
    await s.store.otpChannels.upsert({ chatId: -1001, title: 'OTP', addedBy: OWNER_ID, isActive: true });
    const failing = fakePublisher(false);
    const fwd = new OtpForwardService(s.store, failing, silentLogger, 'Panel - Test', new MemoryCoordination());
    const at = new Date('2026-10-08T12:00:00Z');
    const sms = { number: '2347011111111', sender: 'Yandex', body: 'code 222-222', receivedAt: at, clientId: 1 };
    expect(await fwd.ingest(sms)).toMatchObject({ created: true, posted: 0 });

    const ok = fakePublisher(true);
    const again = new OtpForwardService(s.store, ok, silentLogger, 'Panel - Test', new MemoryCoordination());
    expect(await again.ingest(sms)).toMatchObject({ created: false, posted: 1 });
    expect(ok.texts[0]).toContain('222-222');
  });

  it('overlapping ingest of the same SMS only publishes once', async () => {
    const { s } = await setup();
    await s.store.otpChannels.upsert({ chatId: -1001, title: 'OTP', addedBy: OWNER_ID, isActive: true });
    const coord = new MemoryCoordination();
    const pub = fakePublisher();
    const fwd = new OtpForwardService(s.store, pub, silentLogger, 'Panel - Test', coord);
    const at = new Date('2026-10-08T13:00:00Z');
    const sms = { number: '2347011111111', sender: 'Yandex', body: 'code 333-333', receivedAt: at, clientId: 1 };
    const results = await Promise.all([fwd.ingest(sms), fwd.ingest(sms), fwd.ingest(sms)]);
    expect(results.filter((r) => r.posted > 0)).toHaveLength(1);
    expect(pub.texts).toHaveLength(1);
  });
});

describe('OTP channels (admin)', () => {
  it('only admins can register or stop groups', async () => {
    const { s } = await setup();
    const channels = new OtpChannelService(s.store, s.auth, s.audit);
    await expect(channels.register(actor(5555), -100333, 'G')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await channels.register(owner, -100333, 'G');
    expect((await s.store.otpChannels.listActive()).map((c) => c.chatId)).toEqual([-100333]);
    await channels.stop(owner, -100333);
    expect(await s.store.otpChannels.listActive()).toEqual([]);
  });
});

describe('SMS webhook → OTP forward', () => {
  it('records for the gate and forwards the body without changing gate semantics', async () => {
    const env = await linkedFixture();
    const pub = fakePublisher();
    const fwd = new OtpForwardService(env.s.store, pub, silentLogger, 'Panel - Test');
    await env.s.store.otpChannels.upsert({ chatId: -1001, title: 'OTP', addedBy: OWNER_ID, isActive: true });

    const app = buildHttpServer({
      port: 0,
      services: env.s,
      logger: silentLogger,
      clock: new PanelClock(0),
      webhookSecret: SECRET,
      agentId: 78772,
      otpForward: fwd,
    });

    const { allocation } = await env.s.allocations.allocate(env.emma, 27641, 'm1');
    const at = new Date(Date.now() + 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const num = allocation.numbers[0]!;
    const res = await app.inject({
      method: 'POST',
      url: `/hooks/sms/${SECRET}`,
      payload: {
        clientId: 78772,
        data: {
          datetime: at,
          rid: '27641',
          num,
          cli: 'WhatsApp',
          client: '82849',
          sms: 'Your confirmation code 146-752',
        },
      },
    });
    expect(res.json()).toEqual({ ok: true, recorded: 1, forwarded: 1 });
    expect(pub.texts[0]).toContain('146-752');
    expect(pub.texts[0]).toContain(maskNumber(num));
    expect(await env.s.store.sms.countForNumbers(82849, [num], allocation.completedAt!)).toBe(1);

    // Gate behaviour unchanged: one SMS does not meet a gate of 20.
    await expect(env.s.allocations.allocate(env.emma, 27641, 'm2')).rejects.toMatchObject({ code: 'OTP_RESTRICTED' });
  });

  it('skips forward when there is no body but still counts the SMS for the gate', async () => {
    const env = await linkedFixture();
    const pub = fakePublisher();
    const fwd = new OtpForwardService(env.s.store, pub, silentLogger, 'Panel - Test');
    const app = buildHttpServer({
      port: 0,
      services: env.s,
      logger: silentLogger,
      clock: new PanelClock(0),
      webhookSecret: SECRET,
      otpForward: fwd,
    });
    const { allocation } = await env.s.allocations.allocate(env.emma, 27641, 'm1');
    const at = new Date(Date.now() + 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const res = await app.inject({
      method: 'POST',
      url: `/hooks/sms/${SECRET}`,
      payload: {
        clientId: 78772,
        data: { datetime: at, num: allocation.numbers[0], cli: 'X', client: '82849' },
      },
    });
    expect(res.json()).toEqual({ ok: true, recorded: 1, forwarded: 0 });
    expect(pub.texts).toEqual([]);
  });
});

describe('OTP bot commands', () => {
  const BOT_INFO = {
    id: 888,
    is_bot: true,
    first_name: 'OTP',
    username: 'tn_otp_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as unknown as UserFromGetMe;

  it('/otphere registers a group for admins and refuses strangers', async () => {
    const { s } = await setup();
    const channels = new OtpChannelService(s.store, s.auth, new AuditService(s.store, silentLogger));
    const bot = buildOtpBot('123456:OTP-TEST', {
      channels,
      auth: s.auth,
      logger: silentLogger,
      brandName: 'Blue SMS',
    });
    bot.botInfo = BOT_INFO;
    const replies: string[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === 'sendMessage') replies.push(String((payload as { text?: string }).text ?? ''));
      return { ok: true, result: { message_id: 1, date: 0, chat: { id: -100333, type: 'supergroup' } } } as any;
    });

    const send = async (userId: number, text: string) => {
      const update = {
        update_id: userId,
        message: {
          message_id: userId,
          date: 0,
          chat: { id: -100333, type: 'supergroup', title: 'OTP Group' },
          from: { id: userId, is_bot: false, first_name: 'U' },
          text,
          entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }],
        },
      } as unknown as Update;
      await bot.handleUpdate(update);
    };

    await send(5555, '/otphere');
    expect(replies.at(-1)).toContain('Only the bot owner or its admins');
    expect(await s.store.otpChannels.listActive()).toEqual([]);

    await send(OWNER_ID, '/otphere');
    expect(replies.at(-1)).toContain('will be posted in this group');
    expect((await s.store.otpChannels.listActive())[0]?.chatId).toBe(-100333);

    await send(OWNER_ID, '/otpstop');
    expect(replies.at(-1)).toContain('Stopped posting');
    expect(await s.store.otpChannels.listActive()).toEqual([]);
  });
});

describe('health', () => {
  it('reports whether the OTP forwarder is wired on the main bot', async () => {
    const env = await linkedFixture();
    const without = buildHttpServer({
      port: 0,
      services: env.s,
      logger: silentLogger,
      clock: new PanelClock(0),
    });
    expect((await without.inject({ method: 'GET', url: '/health' })).json()).toMatchObject({ otpForwarder: false });

    const withFwd = buildHttpServer({
      port: 0,
      services: env.s,
      logger: silentLogger,
      clock: new PanelClock(0),
      otpForward: new OtpForwardService(env.s.store, fakePublisher(), silentLogger, 'x'),
    });
    expect((await withFwd.inject({ method: 'GET', url: '/health' })).json()).toMatchObject({ otpForwarder: true });
  });
});
