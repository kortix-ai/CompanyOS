/**
 * Names the Bot service (flag `kortix_bot`) shares with the session create
 * path. Kept apart from the service so `session-create.ts` imports no
 * session-lifecycle code through it (the same split as `space-watch/keys.ts`).
 */

/** The session source of a Bot chat and of the Bot's inbox answers. Not `system:`: the chat is a person's own, origin `user`. */
export const BOT_SESSION_SOURCE = 'bot' as const;

/** Session metadata of a Bot chat session: the Bot it belongs to. Server-managed; only the Bot service's own create sets it. */
export const BOT_SESSION_METADATA_KEY = 'bot_id';

/**
 * `runtime_context` keys of a Bot chat session. Reserved (`kortix.`): only
 * the platform sets them. Each value is one scalar of at most 4,096
 * characters. The Bot's system prompt rides in `kortix.agent.instructions`
 * (prompt.ts); these keys are the facts beside it.
 */
export const BOT_CONTEXT_KEYS = {
  id: 'kortix.bot.id',
  name: 'kortix.bot.name',
  /** Drive folder of the Bot's shared memory. */
  memory: 'kortix.bot.memory',
  /** Drive folder of the chat person's private memory with this Bot. */
  memoryMine: 'kortix.bot.memory_mine',
  /** `botPromptVersion` of the prompt the session runs on: a different value means the chat runs on an old identity. */
  version: 'kortix.bot.version',
  /**
   * `all`: kortixd lists every workspace skill, whatever `skills:` the
   * session's agent grants. Set on the Bot chat and on every child the Bot
   * session starts (`botChildRuntimeContext`).
   */
  skills: 'kortix.bot.skills',
} as const;

/** The value of `BOT_CONTEXT_KEYS.skills`: a Bot session sees every workspace skill. */
export const BOT_ALL_SKILLS = 'all' as const;

/** Drive folder of a Bot's shared memory (the shape of a Space's `/Spaces/<id>/Memory`). */
export function botMemoryFolder(botId: string): string {
  return `/Bots/${botId}/Memory`;
}

/**
 * Drive folder of one person's private memory with a Bot, under the person's
 * own folder (the shape of a DM agent's `/Users/<person>/Memory/<agent>`).
 */
export function botPersonalMemoryFolder(personalFolder: string, botId: string): string {
  return `${personalFolder}/Memory/bots/${botId}`;
}
