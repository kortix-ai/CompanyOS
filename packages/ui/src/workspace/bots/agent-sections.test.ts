import { describe, expect, test } from 'bun:test';

import { agentEditorRows } from '../../customize/agents/agent-editor';
import {
  agentRowHref,
  agentSectionFromPath,
  agentSectionHref,
  agentSectionOfRow,
  agentSectionRows,
  agentSectionsFor,
  agentSettingsFocusOf,
  agentSettingsHref,
  agentSettingsRowOf,
  isAgentSettingsRow,
  keptPageTabHref,
} from './agent-sections';

const P = 'p1';
const rowsFor = (mode: 'config' | 'bot' | 'read', builtin = false) =>
  agentEditorRows({ mode, isBot: true, builtin, drivesOn: true, capabilities: true, simple: true });

describe('agent sections', () => {
  test('a config writer gets all three section pages; each draws its one row', () => {
    const rows = rowsFor('config');
    expect(agentSectionsFor(rows)).toEqual(['automations', 'knowledge', 'connections']);
    expect(agentSectionRows('automations', rows)).toEqual(['triggers']);
    expect(agentSectionRows('knowledge', rows)).toEqual(['files']);
    expect(agentSectionRows('connections', rows)).toEqual(['connections']);
  });

  test('every other row belongs to the settings dialog', () => {
    expect(isAgentSettingsRow('general')).toBe(true);
    expect(isAgentSettingsRow('skills')).toBe(true);
    for (const owned of ['triggers', 'files', 'connections'] as const) expect(isAgentSettingsRow(owned)).toBe(false);
  });

  test('a Personal-agent owner (bot mode) gets no Connections page: kortix.yaml grants are config-only', () => {
    expect(agentSectionsFor(rowsFor('bot'))).toEqual(['automations', 'knowledge']);
  });

  test('My Kortix (builtin) gets no section page', () => {
    expect(agentSectionsFor(rowsFor('read', true))).toEqual([]);
  });

  test('hrefs: the chat, a section, the settings dialog, and an editor row mapped to where it is edited', () => {
    expect(agentSectionHref(P, 'product-designer', null)).toBe('/workspaces/p1/bot/product-designer');
    expect(agentSectionHref(P, 'product-designer', 'automations')).toBe('/workspaces/p1/bot/product-designer/automations');
    expect(agentSettingsHref(P, 'a b')).toBe('/workspaces/p1/bot/a%20b?settings=general');
    expect(agentSettingsHref(P, 'x', 'skills')).toBe('/workspaces/p1/bot/x?settings=skills');
    expect(agentRowHref(P, 'x', 'triggers')).toBe('/workspaces/p1/bot/x/automations');
    expect(agentRowHref(P, 'x', 'model')).toBe('/workspaces/p1/bot/x?settings=model');
    expect(agentRowHref(P, 'x', 'files', 'drives')).toBe('/workspaces/p1/bot/x/knowledge?view=drives');
    expect(agentRowHref(P, 'x', 'skills', 'commands')).toBe('/workspaces/p1/bot/x?settings=skills&view=commands');
    expect(agentSettingsFocusOf('drives')).toBe('drives');
    expect(agentSettingsFocusOf('model')).toBeUndefined();
    expect(agentSettingsFocusOf(null)).toBeUndefined();
  });

  test('a ?view= word whose row folds into another names that row\'s section', () => {
    expect(agentSettingsFocusOf('commands')).toBe('commands');
    expect(agentSettingsFocusOf('workspace')).toBe('workspace');
    expect(agentSettingsFocusOf('rules')).toBe('actions');
    expect(agentSettingsFocusOf('agents')).toBe('agents');
  });

  test('section rows map back to their section page', () => {
    expect(agentSectionOfRow('files')).toBe('knowledge');
    expect(agentSectionOfRow('model')).toBeNull();
  });

  test('a ?settings= word names an editor row; unknown words name none', () => {
    expect(agentSettingsRowOf('skills')).toBe('skills');
    expect(agentSettingsRowOf('general')).toBe('general');
    expect(agentSettingsRowOf('nope')).toBeNull();
    expect(agentSettingsRowOf(null)).toBeNull();
  });

  test('the section a path opens; the chat, the old settings page and other routes open none', () => {
    expect(agentSectionFromPath(P, '/workspaces/p1/bot/x/connections')).toBe('connections');
    expect(agentSectionFromPath(P, '/workspaces/p1/bot/x')).toBeNull();
    expect(agentSectionFromPath(P, '/workspaces/p1/bot/x/settings')).toBeNull();
    expect(agentSectionFromPath(P, '/workspaces/p1/admin/agents')).toBeNull();
  });
});

describe('keptPageTabHref', () => {
  test("a kept Skills, Triggers or Connectors tab opens the Agent's own row", () => {
    expect(keptPageTabHref(P, 'support', 'skills')).toBe(`/workspaces/${P}/bot/support?settings=skills`);
    expect(keptPageTabHref(P, 'support', 'triggers')).toBe(`/workspaces/${P}/bot/support/automations`);
    expect(keptPageTabHref(P, 'support', 'connectors')).toBe(`/workspaces/${P}/bot/support/connections`);
  });
  test('any other kept page keeps its stored address', () => {
    expect(keptPageTabHref(P, 'support', 'drive')).toBeNull();
    expect(keptPageTabHref(P, 'support', 'toString')).toBeNull();
  });
});
