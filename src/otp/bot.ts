import { Bot, GrammyError } from 'grammy';
import type { Logger } from '../lib/logger.js';
import type { AuthService } from '../domain/auth.js';
import { actorLabel, type Actor } from '../domain/actor.js';
import { DomainError, isDomainError } from '../lib/errors.js';
import { esc } from './format.js';
import type { OtpChannelService } from './channels.js';

const GROUP_TYPES = new Set(['group', 'supergroup']);

export interface OtpBotDeps {
  channels: OtpChannelService;
  auth: AuthService;
  logger: Logger;
  brandName: string;
}

function actorOf(ctx: { from?: { id: number; username?: string; first_name?: string } | undefined }): Actor {
  const from = ctx.from;
  if (!from) throw new Error('Update has no sender');
  return { id: from.id, username: from.username ?? null, displayName: from.first_name ?? null };
}

async function statusText(deps: OtpBotDeps, actor: Actor): Promise<string> {
  const { groups, postedToday } = await deps.channels.status(actor);
  const lines = [
    '📨 <b>OTP forwarder</b>',
    '',
    `Brand: ${esc(deps.brandName)}`,
    `Source: panel SMS webhook (<code>data.sms</code>)`,
    `Posted today (UTC): ${postedToday}`,
    '',
    '<b>Posting to:</b>',
  ];
  if (groups.length === 0) {
    lines.push(
      'No group yet. Add me to your group (as owner/admin), or send /otphere there,',
      'or send me <code>/otpadd &lt;group id&gt;</code> here.',
    );
  } else {
    for (const g of groups) {
      lines.push(`• ${esc(g.title || 'Untitled')} (<code>${g.chatId}</code>)`);
    }
  }
  return lines.join('\n');
}

const ANONYMOUS_HINT =
  'I can\'t tell who you are: you\'re posting anonymously as the group. Turn off ' +
  '“Remain anonymous” in your admin rights, or send me <code>/otpadd {chat_id}</code> privately.';

export function buildOtpBot(token: string, deps: OtpBotDeps): Bot {
  const bot = new Bot(token);
  const { channels, auth, logger } = deps;

  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (err) {
      if (isDomainError(err) && err.code === 'PERMISSION_DENIED') {
        const sender = ctx.from?.id;
        if (ctx.chat && GROUP_TYPES.has(ctx.chat.type) && ctx.message?.sender_chat) {
          await ctx.reply(ANONYMOUS_HINT.replace('{chat_id}', String(ctx.chat.id)), { parse_mode: 'HTML' }).catch(() => undefined);
        } else if (ctx.chat) {
          await ctx
            .reply(
              `Only the bot owner or its admins can do this.\nYour Telegram ID: <code>${sender}</code>` +
                (GROUP_TYPES.has(ctx.chat.type) ? ` · this group: <code>${ctx.chat.id}</code>` : ''),
              { parse_mode: 'HTML' },
            )
            .catch(() => undefined);
        }
        return;
      }
      logger.error({ err, updateId: ctx.update.update_id }, 'Unhandled OTP bot error');
    }
  });

  bot.command('start', async (ctx) => {
    if (ctx.chat?.type !== 'private' || !ctx.from) return;
    if (await auth.isAdmin(ctx.from.id)) {
      await ctx.reply(await statusText(deps, actorOf(ctx)), { parse_mode: 'HTML' });
    } else {
      await ctx.reply('📨 I post incoming SMS into my group. There is nothing to do here.');
    }
  });

  bot.command('otpstatus', async (ctx) => {
    if (!ctx.from) return;
    await auth.requireAdmin(actorOf(ctx));
    await ctx.reply(await statusText(deps, actorOf(ctx)), { parse_mode: 'HTML' });
  });

  bot.command('myid', async (ctx) => {
    if (!ctx.from) return;
    let text = `Your Telegram ID: <code>${ctx.from.id}</code>`;
    if (ctx.chat && ctx.chat.type !== 'private') text += `\nThis chat ID: <code>${ctx.chat.id}</code>`;
    await ctx.reply(text, { parse_mode: 'HTML' });
  });

  bot.on('message:new_chat_members', async (ctx) => {
    const me = ctx.me;
    if (!ctx.message.new_chat_members?.some((m) => m.id === me.id)) return;
    if (!ctx.from || !GROUP_TYPES.has(ctx.chat.type)) return;
    const actor = actorOf(ctx);
    if (!(await auth.isAdmin(actor.id))) {
      await ctx.reply('👋 I\'m the OTP bot. The bot owner or an admin must send /otphere here to start posting SMS.');
      return;
    }
    await channels.register(actor, ctx.chat.id, ctx.chat.title ?? null);
    await ctx.reply('✅ Incoming SMS will be posted in this group.');
  });

  bot.command('otphere', async (ctx) => {
    if (!ctx.from || !ctx.chat || !GROUP_TYPES.has(ctx.chat.type)) {
      await ctx.reply('Send /otphere in the group where I should post SMS.');
      return;
    }
    const actor = actorOf(ctx);
    await channels.register(actor, ctx.chat.id, ctx.chat.title ?? null);
    await ctx.reply('✅ Incoming SMS will be posted in this group.');
  });

  bot.command('otpstop', async (ctx) => {
    if (!ctx.from || !ctx.chat || !GROUP_TYPES.has(ctx.chat.type)) {
      await ctx.reply('Send /otpstop in the group where I should stop posting.');
      return;
    }
    await channels.stop(actorOf(ctx), ctx.chat.id);
    await ctx.reply('⏹ Stopped posting SMS in this group. Send /otphere to resume.');
  });

  bot.command('otpadd', async (ctx) => {
    if (!ctx.from || ctx.chat?.type !== 'private') {
      await ctx.reply('Send /otpadd in a private chat with me.');
      return;
    }
    const actor = actorOf(ctx);
    await auth.requireAdmin(actor);
    const raw = (ctx.match as string | undefined)?.trim() ?? '';
    if (!/^-\d{5,20}$/.test(raw)) {
      await ctx.reply(
        'Usage: <code>/otpadd -1001234567890</code>\nGet the group ID by sending /myid in the group (I must already be a member).',
        { parse_mode: 'HTML' },
      );
      return;
    }
    const chatId = Number(raw);
    try {
      const chat = await ctx.api.getChat(chatId);
      if (!GROUP_TYPES.has(chat.type)) {
        await ctx.reply('That chat is not a group.');
        return;
      }
      const title = 'title' in chat ? (chat.title ?? null) : null;
      await channels.register(actor, chatId, title);
      await ctx.reply(`✅ Incoming SMS will be posted in <b>${esc(title || chatId)}</b>.`, { parse_mode: 'HTML' });
      try {
        await ctx.api.sendMessage(chatId, '✅ Incoming SMS will be posted in this group.');
      } catch {
        await ctx.reply('⚠️ I couldn\'t post in that group. Check that I\'m allowed to send messages there.');
      }
    } catch (err) {
      if (err instanceof GrammyError || err instanceof DomainError) {
        await ctx.reply('I can\'t see that group. Add me to it first, then try again.');
        return;
      }
      throw err;
    }
  });

  bot.catch(({ error, ctx }) => {
    logger.error({ err: error, updateId: ctx.update.update_id, actor: ctx.from ? actorLabel(actorOf(ctx)) : null }, 'OTP bot catch');
  });

  return bot;
}

export async function registerOtpCommands(bot: Bot): Promise<void> {
  await bot.api.setMyCommands(
    [
      { command: 'start', description: 'Status' },
      { command: 'otpstatus', description: 'Status' },
      { command: 'otpadd', description: 'Register a group by ID' },
      { command: 'myid', description: 'Show Telegram IDs' },
    ],
    { scope: { type: 'all_private_chats' } },
  );
  await bot.api.setMyCommands(
    [
      { command: 'otphere', description: 'Post incoming SMS in this group (admins)' },
      { command: 'otpstop', description: 'Stop posting SMS here (admins)' },
      { command: 'myid', description: 'Show chat and user IDs' },
    ],
    { scope: { type: 'all_group_chats' } },
  );
}
