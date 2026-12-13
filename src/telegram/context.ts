import type { Context } from 'grammy';
import type { Actor } from '../domain/actor.js';
import type { Services } from '../domain/services.js';
import type { Logger } from '../lib/logger.js';

export interface BotDeps {
  services: Services;
  logger: Logger;
}

export type BotContext = Context & { deps: BotDeps };

/** The acting Telegram user, always taken from the update itself (never from callback data). */
export function actorOf(ctx: Context): Actor {
  const from = ctx.from;
  if (!from) throw new Error('Update has no sender');
  const displayName = [from.first_name, from.last_name].filter(Boolean).join(' ') || null;
  return { id: from.id, username: from.username ?? null, displayName };
}

export const isPrivate = (ctx: Context) => ctx.chat?.type === 'private';
export const isGroup = (ctx: Context) => ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup';
