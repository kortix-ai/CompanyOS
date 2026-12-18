/**
 * An Agent's own pages (`kortix_v2_ux`): the chat, then three sections under
 * the Agent in the sidebar. Each section is one row of the agent editor
 * (`agent-editor.tsx`), drawn as a page of its own:
 *
 *   /bot/<id>                    → the chat
 *   /bot/<id>/automations        → Triggers (schedules, events, webhooks)
 *   /bot/<id>/knowledge          → Files (the Agent's folder and its drives)
 *   /bot/<id>/connections        → Connections
 *   /bot/<id>?settings=<row>     → the chat with the agent editor dialog open
 *                                  on any other row (the header gear)
 *
 * Workspace Customize no longer lists Agents, Skills, Triggers or Connectors
 * with the flag on: they live here, one Agent at a time. Pure.
 */

import { uiRoutes } from '../../lib/routes';
import {
  agentEditorLocationOf,
  MERGED_EDITOR_ROW,
  type AgentEditorFocus,
  type AgentEditorRow,
} from '../../customize/agents/agent-tabs';

export const AGENT_SECTIONS = ['automations', 'knowledge', 'connections'] as const;
export type AgentSection = (typeof AGENT_SECTIONS)[number];

/** The one editor row each section draws. The settings dialog draws the rest. */
export const AGENT_SECTION_ROW = {
  automations: 'triggers',
  knowledge: 'files',
  connections: 'connections',
} as const satisfies Record<AgentSection, AgentEditorRow>;

/** The query word that opens the agent editor dialog over the chat. */
export const AGENT_SETTINGS_PARAM = 'settings';

const OWNED_ROWS: ReadonlySet<AgentEditorRow> = new Set(Object.values(AGENT_SECTION_ROW));

export function isAgentSection(value: string | null | undefined): value is AgentSection {
  return !!value && (AGENT_SECTIONS as readonly string[]).includes(value);
}

/** The editor rows a section draws, from the rows the viewer may open (`agentEditorRows`). */
export function agentSectionRows(section: AgentSection, rows: readonly AgentEditorRow[]): AgentEditorRow[] {
  return rows.filter((row) => row === AGENT_SECTION_ROW[section]);
}

/** True when the settings dialog, not a section page, edits this row. */
export function isAgentSettingsRow(row: AgentEditorRow): boolean {
  return !OWNED_ROWS.has(row);
}

/** The sections a viewer gets, in sidebar order: only those with a row to draw. */
export function agentSectionsFor(rows: readonly AgentEditorRow[]): AgentSection[] {
  return AGENT_SECTIONS.filter((section) => agentSectionRows(section, rows).length > 0);
}

/** The section page that draws an editor row; null: the settings dialog draws it. */
export function agentSectionOfRow(row: AgentEditorRow): AgentSection | null {
  return AGENT_SECTIONS.find((section) => AGENT_SECTION_ROW[section] === row) ?? null;
}

/**
 * The address of an Agent's chat (`section` null) or one of its sections.
 * Null when the host maps no Bot pages.
 */
export function agentSectionHref(projectId: string, botId: string, section: AgentSection | null): string | null {
  const base = uiRoutes().bots?.(projectId, botId);
  if (!base) return null;
  return section ? `${base}/${section}` : base;
}

/**
 * The Agent's chat with the settings dialog open on `row` (General by default).
 * `focus` names the sub-section the row scrolls to (`?view=`).
 */
export function agentSettingsHref(
  projectId: string,
  botId: string,
  row: AgentEditorRow = 'general',
  focus?: AgentEditorFocus,
): string | null {
  const base = agentSectionHref(projectId, botId, null);
  if (!base) return null;
  const href = `${base}?${AGENT_SETTINGS_PARAM}=${encodeURIComponent(row)}`;
  return focus ? `${href}&view=${encodeURIComponent(focus)}` : href;
}

/**
 * The address that edits one editor row of an Agent: its section page, else
 * the settings dialog. `focus` rides along as `?view=` on both.
 */
export function agentRowHref(
  projectId: string,
  botId: string,
  row: AgentEditorRow,
  focus?: AgentEditorFocus,
): string | null {
  const section = agentSectionOfRow(row);
  if (!section) return agentSettingsHref(projectId, botId, row, focus);
  const href = agentSectionHref(projectId, botId, section);
  return href && focus ? `${href}?view=${encodeURIComponent(focus)}` : href;
}

/**
 * The sub-section a `?view=` word names inside the settings dialog; undefined:
 * none or unknown. A word whose row the dialog folds into another
 * (`commands` → Skills) names that row's section.
 */
export function agentSettingsFocusOf(word: string | null | undefined): AgentEditorFocus | undefined {
  const location = agentEditorLocationOf(word);
  if (!location) return undefined;
  return location.focus ?? MERGED_EDITOR_ROW[location.row]?.focus;
}

/** The editor row a `?settings=` word names (old tab words too); null: none or unknown. */
export function agentSettingsRowOf(word: string | null | undefined): AgentEditorRow | null {
  const location = agentEditorLocationOf(word);
  if (!location) return null;
  return MERGED_EDITOR_ROW[location.row]?.row ?? location.row;
}

/** The section a `/bot/<id>/<section>` path opens; null on the chat or any other route. */
export function agentSectionFromPath(projectId: string, pathname: string | null | undefined): AgentSection | null {
  const base = uiRoutes().bots?.(projectId);
  if (!base || !pathname?.startsWith(`${base}/`)) return null;
  const segment = pathname.slice(base.length + 1).split('/')[1];
  return isAgentSection(segment) ? segment : null;
}

/** The editor row each workspace page an Agent's tabs once kept now lives on. */
const KEPT_PAGE_ROW: Readonly<Record<string, AgentEditorRow>> = {
  skills: 'skills',
  triggers: 'triggers',
  connectors: 'connections',
};

/**
 * Where a kept `page` tab of an Agent opens. Its Skills, Triggers and
 * Connectors tabs once stored a Workspace settings root, which now opens the
 * Agents list: they open this Agent's own row instead. Null: the stored
 * address stands (Drive, Review). Pure.
 */
export function keptPageTabHref(projectId: string, botId: string, pageId: string): string | null {
  const row = Object.hasOwn(KEPT_PAGE_ROW, pageId) ? KEPT_PAGE_ROW[pageId] : undefined;
  return row ? agentRowHref(projectId, botId, row) : null;
}
