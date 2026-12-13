import { sequentialize } from '@grammyjs/runner';
import { Bot } from 'grammy';
import { adminComposer } from './admin/adminHandlers.js';
import { groupAdminComposer } from './admin/groupAdminHandlers.js';
import { isPrivate, type BotContext, type BotDeps } from './context.js';
import { Conversations } from './conversation.js';
import { TextRouter } from './router.js';
import { brand } from './texts.js';
import { userComposer } from './user/userHandlers.js';

export interface BotOptions {
  /** Serve the user experience (group /add, linking). */
  user: boolean;
  /** Serve the admin panel. */
  admin: boolean;
  /** Namespaces conversation state when two bots share Redis. */
  scope: string;
}

const UPDATES_PER_WINDOW = 30;
const UPDATE_WINDOW_MS = 10_000;

export function buildBot(token: string, deps: BotDeps, opts: BotOptions): Bot<BotContext> {
  const bot = new Bot<BotContext>(token);
  const { services, logger } = deps;

  bot.use((ctx, next) => {
    ctx.deps = deps;
    return next();
  });
  // Updates from the same user are processed in order; different users run concurrently.
  bot.use(sequentialize((ctx) => ctx.from?.id.toString()));

  // Flood protection per user.
  bot.use(async (ctx, next) => {
    if (!ctx.from) return next();
    const r = await services.coord.hit(`upd:${opts.scope}:${ctx.from.id}`, UPDATES_PER_WINDOW, UPDATE_WINDOW_MS);
    if (r.allowed) return next();
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: '⏳ Slow down a little.' }).catch(() => undefined);
  });

  const router = new TextRouter(new Conversations(services.coord, opts.scope));
  if (opts.user) {
    bot.use(userComposer(router));
    bot.use(groupAdminComposer());
  }
  if (opts.admin) {
    bot.use(adminComposer(router));
    if (!opts.user) {
      bot.command('start', async (ctx) => {
        if (isPrivate(ctx) && (await services.auth.isAdmin(ctx.from!.id))) await ctx.reply('Send /admin to open the admin panel.');
      });
    }
  }

  // Free-text input for multi-step flows (link username/password, admin values). Private chats only.
  bot.on('message', async (ctx, next) => {
    if (!isPrivate(ctx)) return next();
    const text = ctx.msg.text ?? ctx.msg.caption ?? '';
    if (text.startsWith('/')) return next();
    if (!(await router.dispatch(ctx, text))) return next();
  });

  bot.catch(({ error, ctx }) => {
    logger.error({ err: error, updateId: ctx.update.update_id }, 'Unhandled bot error');
  });

  return bot;
}

export async function registerCommands(bot: Bot<BotContext>, opts: BotOptions): Promise<void> {
  const commands = [];
  if (opts.user) {
    commands.push(
      { command: 'add', description: 'Request numbers (in the group)' },
      { command: 'link', description: `Link your ${brand()} account` },
      { command: 'account', description: 'Show your linked account' },
      { command: 'mynumbers', description: 'Get your latest numbers file again' },
      { command: 'help', description: 'How to use this bot' },
    );
  }
  if (opts.admin && !opts.user) commands.push({ command: 'admin', description: 'Open the admin panel' });
  await bot.api.setMyCommands(commands);
}
