import { describe, expect, test } from 'bun:test';
import type { FolderGrant, FolderSubject } from '../drives/folders';
import type { Verdict } from './authorize';
import {
  type ConfigPathFacts,
  configWriteAction,
  configWriteTargets,
  loadConfigWriteFacts,
  NO_CONFIG_WRITES,
  pathLevel,
  pathLevelAtLeast,
  projectFolderLevelOf,
} from './path-access';

const AGENT = 'project.agent.write';
const SKILL = 'project.skill.write';
const FILE = 'project.file.write';

const config = (writes: string[], hidden: ConfigPathFacts['hidden'] = null) => ({ config: { writes: new Set(writes), hidden } });

describe('config write: each path needs its folder’s action', () => {
  test('agents/ needs project.agent.write, and nothing else gives it', () => {
    expect(pathLevel(config([AGENT]), 'config', 'agents/ana.md')).toBe('write');
    expect(pathLevel(config([SKILL, FILE]), 'config', 'agents/ana.md')).toBe('read');
  });

  test('skills/ needs project.skill.write, and nothing else gives it', () => {
    expect(pathLevel(config([SKILL]), 'config', 'skills/research/SKILL.md')).toBe('write');
    expect(pathLevel(config([AGENT, FILE]), 'config', 'skills/research/SKILL.md')).toBe('read');
  });

  test('every other config path needs project.file.write', () => {
    for (const path of ['tools/fetch.ts', 'workflows/daily.md', 'harnesses/opencode/opencode.json', '.kortix/opencode/agent/a.md', 'AGENTS.md', 'notes/prompt.md']) {
      expect(configWriteAction(path)).toBe(FILE);
      expect(pathLevel(config([FILE]), 'config', path)).toBe('write');
      expect(pathLevel(config([AGENT, SKILL]), 'config', path)).toBe('read');
    }
  });

  test('a file named as a folder takes that folder’s action', () => {
    expect(configWriteAction('agents')).toBe(AGENT);
    expect(configWriteAction('skills')).toBe(SKILL);
    expect(configWriteAction('agentsmith/a.md')).toBe(FILE);
  });

  test('a remove in skills/ also needs write on agents; any other path needs only itself', () => {
    expect(configWriteTargets('skills/research/SKILL.md', 'remove')).toEqual(['skills/research/SKILL.md', 'agents']);
    expect(configWriteTargets('skills/research/SKILL.md', 'write')).toEqual(['skills/research/SKILL.md']);
    expect(configWriteTargets('agents/ana.md', 'remove')).toEqual(['agents/ana.md']);
    expect(configWriteTargets('tools/fetch.ts', 'remove')).toEqual(['tools/fetch.ts']);
  });

  test('config has no manage', () => {
    expect(pathLevel(config([AGENT, SKILL, FILE]), 'config', 'agents/ana.md')).toBe('write');
  });
});

describe('config read: the agent and skill scope', () => {
  const hidden = (path: string) => path.startsWith('skills/secret/') || path === 'agents/closed.md';

  test('a path the scope hides is none, whatever the writes', () => {
    expect(pathLevel(config([], hidden), 'config', 'skills/secret/SKILL.md')).toBe('none');
    expect(pathLevel(config([AGENT, SKILL, FILE], hidden), 'config', 'agents/closed.md')).toBe('none');
  });

  test('every other path is read', () => {
    expect(pathLevel({ config: { writes: NO_CONFIG_WRITES, hidden } }, 'config', 'skills/open/SKILL.md')).toBe('read');
    expect(pathLevel({ config: { writes: NO_CONFIG_WRITES, hidden: null } }, 'config', 'agents/closed.md')).toBe('read');
  });

  test('a store with no facts answers none', () => {
    expect(pathLevel({}, 'config', 'agents/ana.md')).toBe('none');
    expect(pathLevel(config([AGENT]), 'files', '/Users/ana')).toBe('none');
  });
});

describe('loadConfigWriteFacts asks IAM as the direct routes do', () => {
  const iam = (refused: string[]) => {
    const asked: string[] = [];
    const ask = async (action: string): Promise<Verdict> => {
      asked.push(action);
      return refused.includes(action) ? { allowed: false, reason: 'project_role_insufficient' } : { allowed: true, reason: 'role' };
    };
    return { asked, ask };
  };

  test('each action once, in the order of the paths', async () => {
    const { asked, ask } = iam([]);
    const targets = ['skills/a/SKILL.md', 'agents/x.md', 'skills/b/SKILL.md', 'tools/t.ts', 'agents'];
    const { facts, verdicts } = await loadConfigWriteFacts(targets, ask);
    expect(asked).toEqual([SKILL, AGENT, FILE]);
    expect([...facts.writes]).toEqual([SKILL, AGENT, FILE]);
    expect(facts.hidden).toBeNull();
    expect(verdicts.size).toBe(3);
    for (const path of targets) expect(pathLevel({ config: facts }, 'config', path)).toBe('write');
  });

  test('stops at the first refusal: the first path below write is the refused one', async () => {
    const { asked, ask } = iam([AGENT]);
    const targets = ['skills/a/SKILL.md', 'agents/x.md', 'tools/t.ts'];
    const { facts, verdicts } = await loadConfigWriteFacts(targets, ask);
    expect(asked).toEqual([SKILL, AGENT]);
    const below = targets.find((path) => !pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write'));
    expect(below).toBe('agents/x.md');
    expect(verdicts.get(AGENT)).toEqual({ allowed: false, reason: 'project_role_insufficient' });
    // Not asked: counts as not held.
    expect(pathLevel({ config: facts }, 'config', 'tools/t.ts')).toBe('read');
  });

  test('no paths, no question', async () => {
    const { asked, ask } = iam([]);
    expect((await loadConfigWriteFacts([], ask)).verdicts.size).toBe(0);
    expect(asked).toEqual([]);
  });
});

describe('files: the folder rules', () => {
  const grants: FolderGrant[] = [
    { path: '/Users/ana', level: 'write', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Research', level: 'read', principalType: 'agent', principalId: 'sa-1' },
    { path: '/Research/Q3', level: 'write', principalType: 'agent', principalId: 'sa-1' },
    { path: '/Project', level: 'read', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Project/Apps', level: 'write', principalType: 'agent', principalId: 'sa-1' },
  ];
  const files = (subject: FolderSubject) => ({ files: { grants, subject } });

  test('a grant covers its folder and everything below it, at its best level', () => {
    const agent = files({ agentId: 'sa-1', projectFolderMade: false });
    expect(pathLevel(agent, 'files', '/Research/notes.md')).toBe('read');
    expect(pathLevel(agent, 'files', '/Research/Q3/plan.md')).toBe('write');
    expect(pathLevel(agent, 'files', '/Company')).toBe('none');
  });

  test('a person’s own folder takes only its own grants; an admin manages the rest', () => {
    const admin = files({ userId: 'root', admin: true, projectFolderMade: false });
    expect(pathLevel(admin, 'files', '/Company/a.md')).toBe('manage');
    expect(pathLevel(admin, 'files', '/Users/ana/a.md')).toBe('none');
    expect(pathLevel(files({ userId: 'ana', projectFolderMade: false }), 'files', '/Users/ana/a.md')).toBe('write');
  });

  test('once the import made /Project, only the grant Kortix computes reaches it', () => {
    const made = { userId: 'ana', agentId: 'sa-1', admin: true, projectFolderMade: true };
    expect(pathLevel(files(made), 'files', '/Project/Apps/x')).toBe('read');
    expect(pathLevel(files({ ...made, userId: 'bob' }), 'files', '/Project/Apps/x')).toBe('none');
    expect(pathLevel(files({ ...made, projectFolderMade: false }), 'files', '/Project/Apps/x')).toBe('manage');
  });

  test('a person’s /Project level: write with file write and push, read with file read, else none', () => {
    expect(projectFolderLevelOf({ read: true, write: true, push: true })).toBe('write');
    expect(projectFolderLevelOf({ read: true, write: true, push: false })).toBe('read');
    expect(projectFolderLevelOf({ read: false, write: true, push: true })).toBe('write');
    expect(projectFolderLevelOf({ read: true, write: false, push: true })).toBe('read');
    expect(projectFolderLevelOf({ read: false, write: false, push: true })).toBeNull();
  });
});
