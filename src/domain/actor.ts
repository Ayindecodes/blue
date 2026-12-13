/** The Telegram user performing an operation (always resolved from the update, never from callback data). */
export interface Actor {
  id: number;
  username: string | null;
  displayName: string | null;
}

export const actorLabel = (a: Actor): string => (a.username ? `@${a.username}` : (a.displayName ?? String(a.id)));
