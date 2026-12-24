'use client';

import { useMemo, useSyncExternalStore } from 'react';

/**
 * A person's own sections in the sidebar's Agents list, kept in this
 * browser per workspace (localStorage), as their pins are (`bot-pins.ts`).
 *
 * The list reads top to bottom: the Agents above everything (`TOP_GROUP`), then
 * each heading with the Agents under it, then the Agents in none ("Other
 * agents"). Inside each stretch the chosen Sort decides the order.
 *
 * Every section has a name: a nameless entry of an older version is dropped and
 * its Agents go back to "Other agents".
 */
export interface AgentGroup {
  id: string;
  name: string;
  folded: boolean;
  agents: string[];
}

/** The entry that holds the Agents put above the first heading. It draws no heading. */
export const TOP_GROUP = 'top';

type ListedAgent = { bot_id: string; builtin?: boolean };
export interface PlacedAgents<T extends ListedAgent> {
  lead: T[];
  groups: { group: AgentGroup; bots: T[] }[];
  rest: T[];
}

const NONE = '[]';
const storageKey = (projectId: string) => `kortix:agent-groups:v1:${projectId}`;
/** Whether "Other agents", the Agents in no section, is folded. */
const restKey = (projectId: string) => `kortix:agent-groups-rest-folded:v1:${projectId}`;

export function parseAgentGroups(raw: string): AgentGroup[] {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const groups = value.flatMap((entry: Partial<AgentGroup> | null) => {
      if (!entry || typeof entry.id !== 'string') return [];
      const name = typeof entry.name === 'string' && entry.id !== TOP_GROUP ? entry.name : '';
      if (!name && entry.id !== TOP_GROUP) return [];
      // An Agent is in one section: the first one that lists it.
      const agents = (Array.isArray(entry.agents) ? entry.agents : []).filter(
        (id): id is string => typeof id === 'string' && !seen.has(id) && !!seen.add(id),
      );
      return [{ id: entry.id, name, folded: entry.folded === true && name !== '', agents }];
    });
    return headingsOf(groups).length > 0 ? groups : [];
  } catch {
    return [];
  }
}

/** The entries that draw a heading: every one but the top. */
export const headingsOf = (groups: readonly AgentGroup[]) => groups.filter((group) => group.id !== TOP_GROUP);

/** Put an Agent under a heading, above all of them (`TOP_GROUP`), or in none (`null`). */
export function fileAgent(groups: readonly AgentGroup[], botId: string, groupId: string | null): AgentGroup[] {
  const all =
    groupId === TOP_GROUP && !groups.some((group) => group.id === TOP_GROUP)
      ? [{ id: TOP_GROUP, name: '', folded: false, agents: [] }, ...groups]
      : groups;
  return all.map((group) => {
    const rest = group.agents.filter((id) => id !== botId);
    return { ...group, agents: group.id === groupId ? [...rest, botId] : rest };
  });
}

/** Move a section to the place of another. */
export function moveGroupOnto(groups: readonly AgentGroup[], id: string, ontoId: string): AgentGroup[] {
  const from = groups.findIndex((group) => group.id === id);
  const to = groups.findIndex((group) => group.id === ontoId);
  if (from < 0 || to < 0 || from === to) return [...groups];
  const next = [...groups];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/**
 * Where each Agent draws. `lead`: the Agents put at the top, and My Kortix and
 * the pinned Agents unless the person filed them. `rest`: the Agents in none.
 * Each list keeps the order of `bots`, pinned first. With no sections,
 * everything is `rest`.
 */
export function placeAgents<T extends ListedAgent>(
  bots: readonly T[],
  groups: readonly AgentGroup[],
  pinned: readonly string[],
): PlacedAgents<T> {
  const headings = headingsOf(groups);
  if (headings.length === 0) return { lead: [], groups: [], rest: [...bots] };
  const home = new Map(groups.flatMap((group) => group.agents.map((id) => [id, group.id] as const)));
  const placeOf = (bot: T) =>
    home.get(bot.bot_id) ?? (bot.builtin === true || pinned.includes(bot.bot_id) ? TOP_GROUP : null);
  const at = (place: string | null) => bots.filter((bot) => placeOf(bot) === place);
  return {
    lead: at(TOP_GROUP),
    groups: headings.map((group) => ({ group, bots: at(group.id) })),
    rest: at(null),
  };
}

/** Take a section away: its Agents go back to "Other agents". */
export function removeSection(groups: readonly AgentGroup[], id: string): AgentGroup[] {
  const next = groups.filter((group) => group.id !== id);
  return headingsOf(next).length > 0 ? next : [];
}

// replica-local: this tab's listeners; other tabs arrive through the `storage` event.
const listeners = new Set<() => void>();
/** What this tab last wrote, for a browser that refuses storage. */
const unsaved = new Map<string, string>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

function read(key: string): string | null {
  try {
    return unsaved.get(key) ?? localStorage.getItem(key);
  } catch {
    return unsaved.get(key) ?? null;
  }
}

function write(key: string, raw: string) {
  try {
    localStorage.setItem(key, raw);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, raw);
  }
  listeners.forEach((listener) => listener());
}

export function updateAgentGroups(projectId: string, change: (groups: AgentGroup[]) => AgentGroup[]) {
  const key = storageKey(projectId);
  write(key, JSON.stringify(change(parseAgentGroups(read(key) ?? NONE))));
}

export function useAgentGroups(projectId: string): AgentGroup[] {
  const raw = useSyncExternalStore(subscribe, () => read(storageKey(projectId)) ?? NONE, () => NONE);
  return useMemo(() => parseAgentGroups(raw), [raw]);
}

/** Whether "Other agents" is folded, and the change of it. */
export function useRestFolded(projectId: string): [boolean, (folded: boolean) => void] {
  const folded = useSyncExternalStore(subscribe, () => read(restKey(projectId)) === '1', () => false);
  return [folded, (next) => write(restKey(projectId), next ? '1' : '0')];
}
