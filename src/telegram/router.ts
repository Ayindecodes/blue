import type { BotContext } from './context.js';
import type { ConversationState, Conversations } from './conversation.js';

type Kind = ConversationState['kind'];
type Handler<K extends Kind> = (ctx: BotContext, state: Extract<ConversationState, { kind: K }>, text: string) => Promise<void>;

/** Dispatches private text messages to whichever multi-step flow the user is in. */
export class TextRouter {
  private readonly handlers = new Map<Kind, Handler<Kind>>();

  constructor(readonly conversations: Conversations) {}

  on<K extends Kind>(kind: K, handler: Handler<K>): void {
    this.handlers.set(kind, handler as unknown as Handler<Kind>);
  }

  /** Returns true when the message was consumed by a flow. */
  async dispatch(ctx: BotContext, text: string): Promise<boolean> {
    const userId = ctx.from?.id;
    if (!userId) return false;
    const state = await this.conversations.get(userId);
    if (!state) return false;
    const handler = this.handlers.get(state.kind);
    if (!handler) return false;
    await handler(ctx, state, text);
    return true;
  }
}
