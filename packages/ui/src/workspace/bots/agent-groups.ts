'use client';

import { useMemo, useSyncExternalStore } from 'react';

/**
 * A person's own sections and lines in the sidebar's Agents list, kept in this
 * browser per workspace (localStorage), as their pins are (`bot-pins.ts`).
 *
 * The list reads top to bottom: the Agents above everything (`TOP_GROUP`), then
 * each heading with the Agents under it, then the Agents in none ("Other
 * agents"). Inside each stretch the chosen Sort decides the order.
 *
 * An entry with a name is a section. One without a name is a line, and a line
 * only divides: it is never folded, it moves alone, and what stands above or
 * below it is read from where it is.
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
  /** "Other agents" has its own heading. Under a last line it needs none: everything below the line is the rest. */
  restHeading: boolean;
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
    return value.flatMap((entry: Partial<AgentGroup> | null) => {
      if (!entry || typeof entry.id !== 'string') return [];
      // An Agent is in one section: the first one that lists it.
      const agents = (Array.isArray(entry.agents) ? entry.agents : []).filter(
        (id): id is string => typeof id === 'string' && !seen.has(id) && !!seen.add(id),
      );
      const name = typeof entry.name === 'string' && entry.id !== TOP_GROUP ? entry.name : '';
      // A line has nothing to unfold it with, so a section that loses its name opens.
      return [{ id: entry.id, name, folded: name !== '' && entry.folded === true, agents }];
    });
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
 * Under a last line the rest joins the line's own Agents, so the line has one
 * list below it. Each list keeps the order of `bots`, pinned first. With no
 * headings, everything is `rest`. `naming`: the entry whose name is being typed,
 * which is no line yet.
 */
export function placeAgents<T extends ListedAgent>(
  bots: readonly T[],
  groups: readonly AgentGroup[],
  pinned: readonly string[],
  naming?: string,
): PlacedAgents<T> {
  const headings = headingsOf(groups);
  if (headings.length === 0) return { lead: [], groups: [], rest: [...bots], restHeading: false };
  const home = new Map(groups.flatMap((group) => group.agents.map((id) => [id, group.id] as const)));
  const last = headings[headings.length - 1]!;
  const lineLast = last.name === '' && last.id !== naming;
  const placeOf = (bot: T) =>
    home.get(bot.bot_id) ?? (bot.builtin === true || pinned.includes(bot.bot_id) ? TOP_GROUP : lineLast ? last.id : null);
  const at = (place: string | null) => bots.filter((bot) => placeOf(bot) === place);
  return {
    lead: at(TOP_GROUP),
    groups: headings.map((group) => ({ group, bots: at(group.id) })),
    rest: at(null),
    restHeading: !lineLast,
  };
}

/** The key of the "Other agents" heading among the list's rows. */
export const REST_ROW = 'rest';

type Row =
  | { key: string; agent: true; /** In no entry: it stays so at the top (a pin) and under a last line. */ loose: 'pin' | 'rest' | null }
  | { key: string; group: AgentGroup; /** Its Agents that draw no row: folded, filtered out or gone. */ hidden: string[] }
  | { key: typeof REST_ROW; rest: true };

function rowsOf(groups: readonly AgentGroup[], placed: PlacedAgents<ListedAgent>): { top: string[]; rows: Row[] } {
  const filed = new Set(groups.flatMap((group) => group.agents));
  const agentRows = (list: readonly ListedAgent[], loose: 'pin' | 'rest'): Row[] =>
    list.map((bot) => ({ key: bot.bot_id, agent: true, loose: filed.has(bot.bot_id) ? null : loose }));
  const shown = new Set([...placed.lead, ...placed.groups.flatMap(({ group, bots }) => (group.folded ? [] : bots))].map((bot) => bot.bot_id));
  return {
    top: (groups.find((group) => group.id === TOP_GROUP)?.agents ?? []).filter((id) => !shown.has(id)),
    rows: [
      ...agentRows(placed.lead, 'pin'),
      ...placed.groups.flatMap(({ group, bots }): Row[] => [
        { key: group.id, group, hidden: group.agents.filter((id) => !shown.has(id)) },
        ...(group.folded ? [] : agentRows(bots, 'rest')),
      ]),
      ...(placed.restHeading ? [{ key: REST_ROW, rest: true } as const, ...agentRows(placed.rest, 'rest')] : []),
    ],
  };
}

/** The entries that draw these rows. */
function groupsOf(top: readonly string[], rows: readonly Row[]): AgentGroup[] {
  const lastHeading = rows.findLast((row) => 'group' in row);
  if (!lastHeading) return [];
  const lead: AgentGroup = { id: TOP_GROUP, name: '', folded: false, agents: [...top] };
  const out = [lead];
  let current: AgentGroup | null = lead;
  for (const row of rows) {
    if ('rest' in row) {
      // A last line stands for this heading.
      if ('group' in lastHeading && lastHeading.group.name !== '') current = null;
    } else if ('group' in row) {
      current = { ...row.group, agents: [...row.hidden] };
      out.push(current);
    } else if (current) {
      if (row.loose && (current === lead ? row.loose === 'pin' : row.loose === 'rest' && current.id === lastHeading.key && current.name === '')) continue;
      current.agents.push(row.key);
      // Agents that joined a folded section would vanish with the move.
      current.folded = false;
    }
  }
  return out;
}

/** Take a section away: its Agents go back to "Other agents". */
export function removeSection(groups: readonly AgentGroup[], id: string): AgentGroup[] {
  const next = groups.filter((group) => group.id !== id);
  return headingsOf(next).length > 0 ? next : [];
}

/** Take a line out of the rows. Under a last line stood the rest, which gets its heading back below a section. */
function withoutLine(rows: readonly Row[], id: string): Row[] {
  const at = rows.findIndex((row) => row.key === id);
  const before = rows.slice(0, at).findLast((row) => 'group' in row);
  const last = !rows.slice(at + 1).some((row) => 'group' in row || 'rest' in row);
  const heading: Row[] = last && before && 'group' in before && before.group.name !== '' ? [{ key: REST_ROW, rest: true }] : [];
  return [...rows.slice(0, at), ...heading, ...rows.slice(at + 1)];
}

/** Put a line above or below a row of the list. Every Agent stays where it is. */
export function moveLine(
  groups: readonly AgentGroup[],
  placed: PlacedAgents<ListedAgent>,
  id: string,
  onto: string,
  below: boolean,
): AgentGroup[] {
  const { top, rows } = rowsOf(groups, placed);
  const line = rows.find((row) => row.key === id);
  if (!line || onto === id) return [...groups];
  const next = withoutLine(rows, id);
  const target = next.findIndex((row) => row.key === onto);
  if (target < 0) return [...groups];
  // Nothing divides "Other agents": the line stops at its heading, and stands for it.
  const rest = next.findIndex((row) => 'rest' in row);
  const at = target + (below ? 1 : 0);
  next.splice(rest >= 0 ? Math.min(at, rest) : at, 0, line);
  return groupsOf(top, next);
}

/** The row a line passes when it moves one step, or null at the end of its way. */
export function lineStep(groups: readonly AgentGroup[], placed: PlacedAgents<ListedAgent>, id: string, down: boolean): string | null {
  const { rows } = rowsOf(groups, placed);
  const at = rows.findIndex((row) => row.key === id);
  const step = at < 0 ? undefined : rows[at + (down ? 1 : -1)];
  if (!step) return null;
  // Down stops at "Other agents", which a last line stands for.
  const next = withoutLine(rows, id);
  const rest = next.findIndex((row) => 'rest' in row);
  return down && rest >= 0 && next.indexOf(step) >= rest ? null : step.key;
}

/** Take a line away. Every Agent stays where it is, now under what stands above. */
export function removeLine(groups: readonly AgentGroup[], placed: PlacedAgents<ListedAgent>, id: string): AgentGroup[] {
  const { top, rows } = rowsOf(groups, placed);
  return rows.some((row) => row.key === id) ? groupsOf(top, withoutLine(rows, id)) : [...groups];
}

/** The entry above a heading: where an Agent dropped just above it goes. */
export function entryAbove(groups: readonly AgentGroup[], id: string): string {
  const headings = headingsOf(groups);
  return headings[headings.findIndex((group) => group.id === id) - 1]?.id ?? TOP_GROUP;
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
