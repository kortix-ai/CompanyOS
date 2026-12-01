/**
 * Who may do what with one Bot (flag `kortix_bot`). Pure rules, no I/O, so
 * the memory layers (memory/layers.ts, through projects/surface.ts) and the
 * Bot service read the same rule. Wire contract: @kortix/api-contract bots.ts.
 */
import type { BotAccess } from '@kortix/api-contract';
import type { bots } from '@kortix/db';

type BotRow = typeof bots.$inferSelect;

/** The caller: a person, and whether they are a workspace admin (`project.write`). */
export interface BotAccessActor {
  userId: string;
  isAdmin: boolean;
}

/**
 * The caller's rights on one Bot:
 * - `configure` and `share`: the owner and workspace admins;
 * - `use`: not archived, and `visibility: 'workspace'` or the owner.
 */
export function botAccess(bot: Pick<BotRow, 'ownerUserId' | 'visibility' | 'archivedAt'>, actor: BotAccessActor): BotAccess {
  const owner = bot.ownerUserId === actor.userId;
  const configure = owner || actor.isAdmin;
  const use = bot.archivedAt === null && (bot.visibility === 'workspace' || owner);
  return { use, configure, share: configure };
}

/** Whether the caller may see the Bot at all: an archived Bot only for a person who can configure it. */
export function botVisible(bot: Pick<BotRow, 'ownerUserId' | 'visibility' | 'archivedAt'>, actor: BotAccessActor): boolean {
  const access = botAccess(bot, actor);
  if (bot.archivedAt !== null) return access.configure;
  return access.use || access.configure;
}
