import { Composer, InlineKeyboard } from 'grammy';
import { DomainError } from '../../lib/errors.js';
import { actorOf, isGroup, type BotContext } from '../context.js';
import { describeError } from '../errors.js';
import { T } from '../texts.js';
import { linkUrl } from '../user/userHandlers.js';

/** Admin commands that must run inside a group, so they live on the bot that is in the group. */
export function groupAdminComposer(): Composer<BotContext> {
  const c = new Composer<BotContext>();
  const s = (ctx: BotContext) => ctx.deps.services;
  const fail = async (ctx: BotContext, err: unknown) => {
    if (err instanceof DomainError && err.code === 'PERMISSION_DENIED') return; // stay silent for non-admins
    await ctx.reply(describeError(err, ctx.deps.logger, { flow: 'group-admin' }).text, { parse_mode: 'HTML' });
  };

  c.command('approvegroup', async (ctx) => {
    if (!isGroup(ctx)) return;
    try {
      const g = await s(ctx).groups.approve(actorOf(ctx), ctx.chat.id, ('title' in ctx.chat && ctx.chat.title) || String(ctx.chat.id));
      await ctx.reply(`✅ /add is now enabled in <b>${g.title}</b>.`, { parse_mode: 'HTML' });
    } catch (err) {
      await fail(ctx, err);
    }
  });
  c.command('disablegroup', async (ctx) => {
    if (!isGroup(ctx)) return;
    try {
      await s(ctx).groups.setEnabled(actorOf(ctx), ctx.chat.id, false);
      await ctx.reply('🔴 /add is now disabled in this group.');
    } catch (err) {
      await fail(ctx, err);
    }
  });
  c.command('linkmessage', async (ctx) => {
    if (!isGroup(ctx) || !(await s(ctx).auth.isAdmin(ctx.from!.id))) return;
    const msg = await ctx.reply(T.linkPinned, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().url(T.linkButton, linkUrl(ctx.me.username)),
    });
    await ctx.api.pinChatMessage(ctx.chat.id, msg.message_id, { disable_notification: true }).catch(() =>
      ctx.reply('ℹ️ Make me an admin with "Pin messages" permission to pin this automatically.'),
    );
    await ctx.deleteMessage().catch(() => undefined);
  });

  return c;
}
