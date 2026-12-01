/**
 * A Bot's two memory layers (flag `kortix_bot`), for the memory routes
 * (memory/layers.ts reaches this file through projects/surface.ts):
 *
 * | Key               | Folder                                  | Reads                     | Writes |
 * |-------------------|-----------------------------------------|---------------------------|--------|
 * | `bot:<bot_id>`    | `/Bots/<bot_id>/Memory`                 | everyone who sees the Bot | people who configure it (owner, admins) |
 * | `bot:<bot_id>:me` | `<caller's folder>/Memory/bots/<bot_id>` | the caller only          | the caller only |
 *
 * The rights are the Bot's (`botAccess`), not Drive folder grants: no grant
 * names `/Bots`. An archived Bot's memory is read-only. A Bot the caller
 * cannot see is null (the route answers 404). Flag off: null.
 */
import { BOT_MEMORY_LAYER_KEY_RE } from '@kortix/api-contract';
import { bots } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { projectFeatureFlagEnabled } from '../../../feature-flags/for-project';
import { db } from '../../../shared/db';
import { botAccess, botVisible } from './access';
import { botMemoryFolder, botPersonalMemoryFolder } from './keys';

export type BotMemoryScope = 'bot' | 'mine';

/** The Bot and scope a layer key names, or null for any other key. Pure. */
export function parseBotMemoryLayerKey(key: string): { botId: string; scope: BotMemoryScope } | null {
  const match = BOT_MEMORY_LAYER_KEY_RE.exec(key);
  if (!match) return null;
  return { botId: match[1]!.toLowerCase(), scope: match[2] ? 'mine' : 'bot' };
}

export interface BotMemoryLayer {
  botId: string;
  scope: BotMemoryScope;
  /** The Bot's name (shared layer) or "<name>, only you" (private layer). */
  name: string;
  /** The layer folder, a Drive path. */
  root: string;
  readOnly: boolean;
  canWrite: boolean;
}

/**
 * The layer of a Bot key for `viewer`, or null when the key names no Bot of
 * the project the viewer sees. `personalFolder`: the viewer's own Drive
 * folder (`/Users/<name>`). `isAdmin` is asked only when the viewer does not
 * own the Bot.
 */
export async function botMemoryLayer(
  projectId: string,
  key: string,
  viewer: { userId: string; isAdmin: () => Promise<boolean>; personalFolder: string },
): Promise<BotMemoryLayer | null> {
  const parsed = parseBotMemoryLayerKey(key);
  if (!parsed) return null;
  if (!(await projectFeatureFlagEnabled(projectId, 'kortix_bot'))) return null;
  const [row] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.botId, parsed.botId), eq(bots.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  const isAdmin = row.ownerUserId === viewer.userId ? false : await viewer.isAdmin();
  const actor = { userId: viewer.userId, isAdmin };
  if (!botVisible(row, actor)) return null;
  const readOnly = row.archivedAt !== null;
  if (parsed.scope === 'bot') {
    return {
      ...parsed,
      name: row.name,
      root: botMemoryFolder(row.botId),
      readOnly,
      canWrite: !readOnly && botAccess(row, actor).configure,
    };
  }
  return {
    ...parsed,
    name: row.name,
    root: botPersonalMemoryFolder(viewer.personalFolder, row.botId),
    readOnly,
    canWrite: !readOnly,
  };
}
