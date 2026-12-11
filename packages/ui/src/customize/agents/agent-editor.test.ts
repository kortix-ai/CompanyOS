import type { AgentConfigBlock, Bot } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { canOpenAgentEditorDialog } from './agent-editor-dialog';
import { agentEditorMode, agentEditorRows, botUpdateFromDraft } from './agent-editor';

const access = (configure: boolean) => ({ use: true, configure, share: configure });

describe('agentEditorMode: never takes editing from someone who has it', () => {
  test('a writer edits kortix.yaml', () => {
    expect(agentEditorMode({ canWriteConfig: true, bot: null })).toBe('config');
    expect(agentEditorMode({ canWriteConfig: true, bot: { access: access(true) } })).toBe('config');
  });
  test("a Personal agent's owner without project.agent.write edits through the Bot API", () => {
    expect(agentEditorMode({ canWriteConfig: false, bot: { access: access(true) } })).toBe('bot');
  });
  test('anyone else reads', () => {
    expect(agentEditorMode({ canWriteConfig: false, bot: { access: access(false) } })).toBe('read');
    expect(agentEditorMode({ canWriteConfig: false, bot: null })).toBe('read');
  });
  test('My Kortix is never written here, even by a writer', () => {
    expect(agentEditorMode({ canWriteConfig: true, bot: { access: access(true), builtin: true } })).toBe('read');
  });
});

describe('agentEditorRows', () => {
  test('a writer on a Bot with drives and a capability on gets all thirteen rows, in nav order', () => {
    expect(agentEditorRows({ mode: 'config', isBot: true, drivesOn: true, capabilities: true })).toEqual([
      'general',
      'instructions',
      'model',
      'people',
      'channels',
      'triggers',
      'connections',
      'apps',
      'files',
      'secrets',
      'identity',
      'kortix',
      'advanced',
    ]);
  });
  test('an agent not in the sidebar has no Identity; without drives no Files', () => {
    const rows = agentEditorRows({ mode: 'config', isBot: false, drivesOn: false, capabilities: true });
    expect(rows).not.toContain('identity');
    expect(rows).not.toContain('files');
    expect(rows).toContain('advanced');
  });
  test('a Bot keeps Identity with no capability on: its Drive folder is a built-in', () => {
    expect(agentEditorRows({ mode: 'bot', isBot: true, drivesOn: false, capabilities: false })).toContain('identity');
  });
  test('a host with no Kortix Apps screen has no Apps row', () => {
    expect(agentEditorRows({ mode: 'config', isBot: true, drivesOn: true, capabilities: true, appsScreen: false })).not.toContain('apps');
  });
  test('the Bot API mode drops the rows only kortix.yaml saves', () => {
    expect(agentEditorRows({ mode: 'bot', isBot: true, drivesOn: true, capabilities: true })).toEqual([
      'general',
      'instructions',
      'model',
      'people',
      'channels',
      'triggers',
      'files',
      'identity',
      'kortix',
    ]);
  });
  test('My Kortix: General, and Identity while a capability is on', () => {
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: true })).toEqual(['general', 'identity']);
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: false })).toEqual(['general']);
  });
});

describe('botUpdateFromDraft', () => {
  const baseline: AgentConfigBlock = {
    title: 'Scout',
    behavior: { description: 'd', prompt: 'old', model: 'a/b', color: '#2b91f7' },
  } as AgentConfigBlock;
  test('nothing changed: an empty write', () => {
    expect(botUpdateFromDraft(baseline, baseline)).toEqual({});
  });
  test('sends only trimmed fields that differ, in the Bot API names', () => {
    const draft = {
      title: ' Scout ',
      behavior: { description: 'new ', prompt: 'new prompt', model: undefined, color: undefined },
    } as unknown as AgentConfigBlock;
    expect(botUpdateFromDraft(baseline, draft)).toEqual({
      description: 'new',
      instructions: 'new prompt',
      model: null,
      color: null,
    });
    expect(botUpdateFromDraft(baseline, { ...baseline, title: 'Ranger' } as AgentConfigBlock)).toEqual({ name: 'Ranger' });
  });
  test('an unreadable prompt file never sends instructions', () => {
    const draft = { ...baseline, behavior: { ...baseline.behavior, prompt: 'new' } } as AgentConfigBlock;
    expect(botUpdateFromDraft(baseline, draft, { instructionsUnavailable: true })).toEqual({});
  });
});

describe('canOpenAgentEditorDialog', () => {
  test('a viewer who may not configure the agent gets no gear', () => {
    expect(canOpenAgentEditorDialog({ access: access(false) } as Bot)).toBe(false);
    expect(canOpenAgentEditorDialog({ access: access(true) } as Bot)).toBe(true);
  });
});
