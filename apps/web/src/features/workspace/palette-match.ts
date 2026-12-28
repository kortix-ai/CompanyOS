/**
 * The palette's own match rule, one pair for every palette group: the query's
 * words, and a text that has every one of them, order irrelevant.
 */

/** The query's match unit: its words, lowercased, empties dropped. */
export function paletteWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Every word appears somewhere in the text, order irrelevant. */
export function matchesAllWords(text: string, words: string[]): boolean {
  const haystack = text.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

type AgentChatRow = { bot_id: string; name: string; description: string; archived_at?: string | null };

/** What an agent's row is found by: the word "agents", its name, its slug and what it is for. */
export function agentChatText(bot: AgentChatRow, heading: string): string {
  return `${bot.name} ${bot.bot_id} agents ${heading} chat ${bot.description}`;
}

/** The agents a query finds, those whose name has it first: at most `max`, and all of them for the word "agents". */
export function agentChatResults<T extends AgentChatRow>(bots: readonly T[], query: string, heading: string, max = 8): T[] {
  const words = paletteWords(query);
  if (words.length === 0) return [];
  const found = bots.filter((bot) => !bot.archived_at && matchesAllWords(agentChatText(bot, heading), words));
  const named = (bot: T) => matchesAllWords(bot.name, words);
  const all = matchesAllWords(`agents ${heading}`, words) && words.join('').length > 3;
  return [...found.filter(named), ...found.filter((bot) => !named(bot))].slice(0, all ? undefined : max);
}

export interface AgentSettingDef {
  id: string;
  label: string;
  keywords: string;
  /** My Kortix has this setting too: its page holds General and Memory only. */
  builtin?: boolean;
}

/**
 * One agent's settings, by name: "auto review", "triggers", "design triggers". The query must name the
 * setting; its other words name the agent. The open agent leads, then the roster's order, at most `max`.
 */
export function agentSettingResults<T extends AgentChatRow & { builtin?: boolean }, S extends AgentSettingDef>(
  bots: readonly T[],
  settings: readonly S[],
  query: string,
  currentBotId: string | null = null,
  max = 8,
): Array<{ bot: T; setting: S }> {
  const words = paletteWords(query);
  // Two letters light up half the list.
  if (words.join('').length < 3) return [];
  const starts = (text: string, word: string) => text.toLowerCase().split(/[\s-]+/).some((own) => own.startsWith(word));
  const live = bots.filter((bot) => !bot.archived_at);
  const ordered = [...live.filter((bot) => bot.bot_id === currentBotId), ...live.filter((bot) => bot.bot_id !== currentBotId)];
  return settings
    .map((setting) => ({ setting, names: (word: string) => starts(`${setting.label} ${setting.keywords}`, word) }))
    .filter(({ names }) => words.some(names))
    .flatMap(({ setting, names }) =>
      ordered.filter((bot) => (!bot.builtin || setting.builtin) && words.every((word) => names(word) || starts(`${bot.name} ${bot.bot_id}`, word))).map((bot) => ({ bot, setting })),
    )
    .slice(0, max);
}
