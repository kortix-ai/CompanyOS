import type { Bot, BotRun } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { grantAllows, nextConnectorGrant } from './bot-apps';
import { toggleCapability } from './bot-modal-capabilities';
import { workRuns } from './bot-runs';
import { botSettingsPanes, detailsChanges } from './bot-settings-modal';
import { BOT_TEMPLATES, botTemplateOf } from './bot-templates';

const access = (configure: boolean) => ({ use: true, configure, share: configure });

describe('botSettingsPanes', () => {
  test('a viewer who may not configure the Bot gets no pane', () => {
    expect(botSettingsPanes({ access: access(false) } as Bot)).toEqual([]);
  });
  test('a configurable Bot gets every pane in order; Drive and the agent link are rows of General', () => {
    expect(botSettingsPanes({ access: access(true) } as Bot)).toEqual(['general', 'access', 'apps', 'capabilities']);
  });
  test('My Kortix gets General and Capabilities only', () => {
    expect(botSettingsPanes({ access: access(true), builtin: true } as Bot)).toEqual(['general', 'capabilities']);
  });
  test('no capability flag on: no Capabilities pane', () => {
    expect(botSettingsPanes({ access: access(true) } as Bot, { capabilities: false })).toEqual(['general', 'access', 'apps']);
    expect(botSettingsPanes({ access: access(true), builtin: true } as Bot, { capabilities: false })).toEqual(['general']);
  });
  test('a viewer who may not write agents gets no Apps pane', () => {
    expect(botSettingsPanes({ access: access(true) } as Bot, { apps: false })).toEqual(['general', 'access', 'capabilities']);
  });
});

describe('detailsChanges', () => {
  test('sends only trimmed fields that differ', () => {
    expect(detailsChanges({ name: 'Scout', description: 'd' }, { name: ' Scout ', description: 'new ' })).toEqual({ description: 'new' });
    expect(detailsChanges({ name: 'Scout', description: 'd' }, { name: 'Scout', description: 'd' })).toEqual({});
  });
});

describe('toggleCapability', () => {
  test('adds and removes, kept in BOT_CAPABILITIES order', () => {
    expect(toggleCapability(['browser', 'vault'], 'payments', true)).toEqual(['vault', 'payments', 'browser']);
    expect(toggleCapability(['vault', 'browser'], 'vault', false)).toEqual(['browser']);
    expect(toggleCapability([], 'payments', false)).toEqual([]);
  });
});

describe('connector grant', () => {
  test('all allows every connector', () => {
    expect(grantAllows('all', 'gmail')).toBe(true);
    expect(grantAllows(['slack'], 'gmail')).toBe(false);
  });
  test('turning one off from all lists the others, sorted', () => {
    expect(nextConnectorGrant('all', ['slack', 'gmail', 'github'], 'gmail', false)).toEqual(['github', 'slack']);
    expect(nextConnectorGrant('all', ['slack'], 'slack', true)).toBe('all');
  });
  test('a list stays a list', () => {
    expect(nextConnectorGrant(['slack'], ['slack', 'gmail'], 'gmail', true)).toEqual(['gmail', 'slack']);
    expect(nextConnectorGrant(['gmail', 'slack'], ['slack', 'gmail'], 'slack', false)).toEqual(['gmail']);
  });
});

describe('workRuns', () => {
  const run = (id: string, trigger: string, created_at: string) => ({ session_id: id, trigger, created_at }) as unknown as BotRun;
  test('drops chat turns and sorts newest first', () => {
    const out = workRuns([run('a', 'manual', '2026-01-01T00:00:00Z'), run('b', 'chat', '2026-01-03T00:00:00Z'), run('c', 'cron', '2026-01-02T00:00:00Z')]);
    expect(out.map((entry) => entry.session_id)).toEqual(['c', 'a']);
  });
});

describe('botTemplateOf', () => {
  const template = BOT_TEMPLATES[0]!;
  test('matches a Bot made from a template by its instructions', () => {
    expect(botTemplateOf({ name: 'Renamed', instructions: template.instructions })?.id).toBe(template.id);
  });
  test('a blank Bot has no template', () => {
    expect(botTemplateOf({ bot_id: 'blank-bot-x', name: 'Blank bot x', instructions: 'Do things.' })).toBeUndefined();
  });
});
