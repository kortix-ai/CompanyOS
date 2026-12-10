import { describe, expect, test } from 'bun:test';
import type { FolderGrant, FolderSubject } from '../drives/folders';
import type { Verdict } from './authorize';
import type { Credential } from './actor';
import {
  agentRule,
  agentSeedGrants,
  agentSeedLevels,
  type ConfigAccessFacts,
  configAccessLevel,
  configLevelAction,
  configShareLevel,
  configWriteTargets as writeTargetsOf,
  type ConfigPathFacts,
  configPrincipalKind,
  configWriteAction,
  configWriteTargets,
  grantLevel,
  grantWithinScope,
  levelTreeOf,
  levelTreePath,
  loadConfigAccessFacts,
  loadConfigWriteFacts,
  NO_CONFIG_WRITES,
  pathLevel,
  pathLevelAtLeast,
  projectFolderLevelOf,
  roleRule,
  treePath,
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

// ─── path_access on (Drive-style Access Plan A2.2) ─────────────────────────

describe('treePath: config paths in the config tree', () => {
  test('root at the top: agent files beside it are /Agents, skills /Skills, every other path /Config', () => {
    expect(treePath('agents/alpha.yaml', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(treePath('agents/alpha.yml', 'kortix.yaml')).toBe('/Agents/alpha.yml');
    expect(treePath('skills/triage/SKILL.md', 'kortix.yaml')).toBe('/Skills/triage/SKILL.md');
    expect(treePath('skills', 'kortix.yaml')).toBe('/Skills');
    expect(treePath('workflows/daily.md', 'kortix.yaml')).toBe('/Config/workflows/daily.md');
    expect(treePath('kortix.yaml', 'kortix.yaml')).toBe('/Config/kortix.yaml');
  });

  test('the agent folder holds agent files one level deep, .yaml or .yml only; the rest of it is /Config', () => {
    expect(treePath('agents/sub/alpha.yaml', 'kortix.yaml')).toBe('/Config/agents/sub/alpha.yaml');
    expect(treePath('agents/alpha.md', 'kortix.yaml')).toBe('/Config/agents/alpha.md');
    expect(treePath('agents', 'kortix.yaml')).toBe('/Config/agents');
    expect(treePath('agentsmith/alpha.yaml', 'kortix.yaml')).toBe('/Config/agentsmith/alpha.yaml');
  });

  test('root in a folder: the agent folder is beside it; skills stay the top-level config folder', () => {
    expect(treePath('config/agents/alpha.yaml', 'config/kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(treePath('agents/alpha.yaml', 'config/kortix.yaml')).toBe('/Config/agents/alpha.yaml');
    expect(treePath('config/kortix.yaml', 'config/kortix.yaml')).toBe('/Config/config/kortix.yaml');
    expect(treePath('skills/triage/SKILL.md', 'config/kortix.yaml')).toBe('/Skills/triage/SKILL.md');
    expect(treePath('config/skills/triage/SKILL.md', 'config/kortix.yaml')).toBe('/Config/config/skills/triage/SKILL.md');
  });
});

/** `may` holding exactly `actions`. */
const holds = (...actions: string[]) => (action: string) => actions.includes(action);

describe('roleRule: today\'s write action decides, per top folder', () => {
  test('/Agents: manage with project.agent.write, else read', () => {
    expect(roleRule(holds(AGENT), 'agents/alpha.yaml', '/Agents/alpha.yaml')).toBe('manage');
    expect(roleRule(holds(SKILL, FILE), 'agents/alpha.yaml', '/Agents/alpha.yaml')).toBe('read');
  });

  test('/Skills: write with project.skill.write, else read', () => {
    expect(roleRule(holds(SKILL), 'skills/triage/SKILL.md', '/Skills/triage/SKILL.md')).toBe('write');
    expect(roleRule(holds(AGENT, FILE), 'skills/triage/SKILL.md', '/Skills/triage/SKILL.md')).toBe('read');
  });

  test('/Config: the action of the config path, as today (project.file.write; agents/ files project.agent.write)', () => {
    expect(roleRule(holds(FILE), 'workflows/daily.md', '/Config/workflows/daily.md')).toBe('write');
    expect(roleRule(holds(AGENT, SKILL), 'workflows/daily.md', '/Config/workflows/daily.md')).toBe('read');
    expect(roleRule(holds(AGENT), 'agents/alpha.md', '/Config/agents/alpha.md')).toBe('write');
    expect(roleRule(holds(FILE), 'agents/alpha.md', '/Config/agents/alpha.md')).toBe('read');
  });

  test('root in a folder: an agent file beside it takes project.agent.write, as agents/<n>.yaml does; flag off, check 2 still asks project.file.write', () => {
    expect(configWriteAction('config/agents/alpha.yaml')).toBe(FILE);
    expect(configLevelAction('config/agents/alpha.yaml', 'config/kortix.yaml')).toBe(AGENT);
    expect(configLevelAction('config/agents/alpha/prompt.md', 'config/kortix.yaml')).toBe(AGENT);
    expect(configLevelAction('config/agents', 'config/kortix.yaml')).toBe(AGENT);
    expect(configLevelAction('config/workflows/x.md', 'config/kortix.yaml')).toBe(FILE);
    expect(configLevelAction('agents/alpha.md', 'kortix.yaml')).toBe(AGENT);
    expect(roleRule(holds(AGENT), 'config/agents/alpha.yaml', '/Agents/alpha.yaml')).toBe('manage');
    expect(roleRule(holds(FILE), 'config/agents/alpha.yaml', '/Agents/alpha.yaml')).toBe('read');
  });
});

describe('agentRule: its list ∩ ceiling holds the path\'s write action, or it reads', () => {
  const paths: Array<[string, string, string]> = [
    ['agents/alpha.yaml', '/Agents/alpha.yaml', AGENT],
    ['skills/triage/SKILL.md', '/Skills/triage/SKILL.md', SKILL],
    ['workflows/daily.md', '/Config/workflows/daily.md', FILE],
  ];
  for (const [path, tree, action] of paths) {
    test(`${path}: write (manage in /Agents) with ${action}, read without it`, () => {
      const up = action === AGENT ? 'manage' : 'write';
      expect(agentRule(holds(action), path, tree)).toBe(up);
      expect(agentRule(holds(AGENT, SKILL, FILE), path, tree)).toBe(up);
      expect(agentRule(holds(...[AGENT, SKILL, FILE].filter((a) => a !== action)), path, tree)).toBe('read');
      expect(agentRule(holds(), path, tree)).toBe('read');
    });
  }
});

describe('configPrincipalKind: the principal behind a credential', () => {
  const session = (extra: Partial<Extract<Credential, { kind: 'agent_session' }>>): Credential => ({
    kind: 'agent_session',
    tokenId: 't',
    projectId: 'p',
    sessionId: 's',
    agentGrant: null,
    serviceAccountId: 'sa',
    activated: false,
    ...extra,
  });

  test('people, service accounts, agents and borrowed sessions', () => {
    expect(configPrincipalKind({ kind: 'jwt' }, null)).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: null }, { sessionId: null, agentGrant: null })).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: null }, null)).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: 'p' }, { sessionId: 's', agentGrant: null })).toBe('borrowed');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: 'p' }, { sessionId: null, agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all', env: 'all' } })).toBe('borrowed');
    expect(configPrincipalKind({ kind: 'service_account', serviceAccountId: 'sa' }, null)).toBe('service_account');
    expect(configPrincipalKind(session({ agentPrincipal: true }), null)).toBe('agent');
    // An agent key: no session, governed.
    expect(configPrincipalKind(session({ sessionId: null, serviceAccountKey: true, agentPrincipal: true }), null)).toBe('agent');
    // A bot key: no session, no governed grant.
    expect(configPrincipalKind(session({ sessionId: null, serviceAccountKey: true }), null)).toBe('service_account');
    // A session that is no governed agent acts as its launcher.
    expect(configPrincipalKind(session({}), null)).toBe('borrowed');
    expect(configPrincipalKind({ kind: 'sandbox' }, null)).toBe('person');
  });
});

describe('grantLevel: a grant covers its path and below it', () => {
  const grants: FolderGrant[] = [
    { path: '/Config', level: 'read', principalType: 'user', principalId: 'ana' },
    { path: '/Config/workflows/team', level: 'write', principalType: 'user', principalId: 'ana' },
    { path: '/Agents/alpha.yaml', level: 'manage', principalType: 'user', principalId: 'ana' },
  ];

  test('a folder grant reaches every depth below it; a deeper grant raises its own subtree only', () => {
    expect(grantLevel(grants, '/Config/workflows/daily.md')).toBe('read');
    expect(grantLevel(grants, '/Config/workflows/team/a/b.md')).toBe('write');
    expect(grantLevel(grants, '/Config/workflows/teammate.md')).toBe('read');
  });

  test('a file grant covers that file alone', () => {
    expect(grantLevel(grants, '/Agents/alpha.yaml')).toBe('manage');
    expect(grantLevel(grants, '/Agents/beta.yaml')).toBe('none');
    expect(grantLevel(grants, '/Agents/alpha.yaml.bak')).toBe('none');
    expect(grantLevel(grants, '/Agents')).toBe('none');
  });

  test('no grant: none', () => {
    expect(grantLevel([], '/Skills/triage/SKILL.md')).toBe('none');
  });
});

describe('configAccessLevel: the best of the rule and the grants', () => {
  const access = (kind: ConfigAccessFacts['kind'], grants: FolderGrant[] = [], root = 'kortix.yaml'): ConfigAccessFacts => ({ kind, root, grants });
  const facts = (writes: string[], hidden: ConfigPathFacts['hidden'] = null) => ({ writes: new Set(writes), hidden });

  test('a grant raises a path the rule reads; the rule keeps a level above a grant', () => {
    const grants: FolderGrant[] = [{ path: '/Skills/triage', level: 'write', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('skills/triage/SKILL.md', facts([]), access('person', grants))).toBe('write');
    expect(configAccessLevel('skills/other/SKILL.md', facts([]), access('person', grants))).toBe('read');
    const low: FolderGrant[] = [{ path: '/Agents', level: 'read', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('agents/alpha.yaml', facts([AGENT]), access('person', low))).toBe('manage');
  });

  test('the read scope takes the rule away; a grant still opens the path', () => {
    const hidden = (path: string) => path === 'agents/closed.yaml';
    expect(configAccessLevel('agents/closed.yaml', facts([AGENT], hidden), access('person'))).toBe('none');
    const grants: FolderGrant[] = [{ path: '/Agents/closed.yaml', level: 'read', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('agents/closed.yaml', facts([AGENT], hidden), access('person', grants))).toBe('read');
  });

  test('a borrowed session resolves as the person it acts for, at every path, for every set of write actions', () => {
    const paths = ['agents/alpha.yaml', 'agents/alpha.md', 'skills/triage/SKILL.md', 'workflows/daily.md', 'kortix.yaml', 'agents', 'skills'];
    const grants: FolderGrant[] = [{ path: '/Config/workflows', level: 'write', principalType: 'user', principalId: 'ana' }];
    for (const writes of subsets([AGENT, SKILL, FILE])) {
      for (const path of paths) {
        expect([path, writes, configAccessLevel(path, facts(writes), access('borrowed', grants))]).toEqual([path, writes, configAccessLevel(path, facts(writes), access('person', grants))]);
      }
    }
  });
});

describe('the read terms of the rule (A4.1): /Agents reads with no action, /Skills and /Config need project.file.read', () => {
  const access = (kind: ConfigAccessFacts['kind'], fileRead?: boolean, grants: FolderGrant[] = []): ConfigAccessFacts => ({ kind, root: 'kortix.yaml', grants, ...(fileRead === undefined ? {} : { fileRead }) });
  const facts = (writes: string[], hidden: ConfigPathFacts['hidden'] = null) => ({ writes: new Set(writes), hidden });

  test('without project.file.read and below write: an agent file reads, a skill file and every other config file are none', () => {
    for (const rule of [roleRule, agentRule]) {
      expect(rule(holds(), 'agents/alpha.yaml', '/Agents/alpha.yaml', false)).toBe('read');
      expect(rule(holds(), 'skills/triage/SKILL.md', '/Skills/triage/SKILL.md', false)).toBe('none');
      expect(rule(holds(), 'workflows/daily.md', '/Config/workflows/daily.md', false)).toBe('none');
      expect(rule(holds(), 'kortix.yaml', '/Config/kortix.yaml', false)).toBe('none');
      expect(rule(holds(), 'agents/alpha.md', '/Config/agents/alpha.md', false)).toBe('none');
    }
  });

  test('a write action decides before the read term: write (manage on an agent file) with or without project.file.read', () => {
    for (const rule of [roleRule, agentRule]) {
      expect(rule(holds(AGENT), 'agents/alpha.yaml', '/Agents/alpha.yaml', false)).toBe('manage');
      expect(rule(holds(SKILL), 'skills/triage/SKILL.md', '/Skills/triage/SKILL.md', false)).toBe('write');
      expect(rule(holds(FILE), 'workflows/daily.md', '/Config/workflows/daily.md', false)).toBe('write');
    }
  });

  test('with project.file.read, or a decision point that asked its own read right (fileRead absent): read, as today', () => {
    for (const path of ['agents/alpha.yaml', 'skills/triage/SKILL.md', 'workflows/daily.md', 'kortix.yaml']) {
      expect(configAccessLevel(path, facts([]), access('person', true))).toBe('read');
      expect(configAccessLevel(path, facts([]), access('person'))).toBe('read');
      expect(configAccessLevel(path, facts([]), access('agent'))).toBe('read');
    }
    expect(configAccessLevel('workflows/daily.md', facts([]), access('person', false))).toBe('none');
    expect(configAccessLevel('workflows/daily.md', facts([]), access('agent', false))).toBe('none');
  });

  test('the usable term (`hidden`) closes the path whatever the read term; a grant opens it, and opens a path the read term closes', () => {
    const hidden = (path: string) => path.startsWith('skills/triage/');
    expect(configAccessLevel('skills/triage/SKILL.md', facts([SKILL], hidden), access('person', true))).toBe('none');
    const grants: FolderGrant[] = [
      { path: '/Skills/triage', level: 'read', principalType: 'user', principalId: 'ana' },
      { path: '/Config/workflows', level: 'read', principalType: 'user', principalId: 'ana' },
    ];
    expect(configAccessLevel('skills/triage/SKILL.md', facts([], hidden), access('person', true, grants))).toBe('read');
    expect(configAccessLevel('workflows/daily.md', facts([]), access('person', false, grants))).toBe('read');
    expect(configAccessLevel('tools/x.ts', facts([]), access('person', false, grants))).toBe('none');
  });
});

/** Every subset of `items`. */
function subsets<T>(items: T[]): T[][] {
  return items.reduce<T[][]>((all, item) => [...all, ...all.map((s) => [...s, item])], [[]]);
}

describe('flag off: today\'s function, untouched; flag on with no grant: the same write answers', () => {
  const paths = [
    'agents/alpha.yaml',
    'agents/alpha.md',
    'agents/sub/alpha.yaml',
    'agents',
    'skills/triage/SKILL.md',
    'skills',
    'workflows/daily.md',
    'tools/fetch.ts',
    'kortix.yaml',
    'config/agents/alpha.yaml',
    'harnesses/opencode/opencode.json',
  ];

  test('facts without `access` answer by today\'s rule: config has no manage, every path below write reads', () => {
    expect(pathLevel(config([AGENT, SKILL, FILE]), 'config', 'agents/alpha.yaml')).toBe('write');
    expect(pathLevel(config([FILE]), 'config', 'config/agents/alpha.yaml')).toBe('write');
    expect(pathLevel(config([]), 'config', 'agents/alpha.yaml')).toBe('read');
  });

  test('for every principal kind, root and set of write actions, write or not is today\'s answer; the one exception is the agents folder beside a root in a folder', () => {
    for (const root of ['kortix.yaml', 'config/kortix.yaml']) {
      for (const kind of ['person', 'service_account', 'agent', 'borrowed'] as const) {
        for (const writes of subsets([AGENT, SKILL, FILE])) {
          for (const path of paths) {
            // `config/agents/<n>.yaml` beside `config/kortix.yaml`: project.agent.write decides with the flag on, as for
            // `agents/<n>.yaml`, so an agent's live rule equals its seed rows; today's check 2 asks project.file.write.
            const nestedAgent = root === 'config/kortix.yaml' && path.startsWith('config/agents/');
            const today = nestedAgent ? writes.includes(AGENT) : pathLevelAtLeast(pathLevel(config(writes), 'config', path), 'write');
            const on = pathLevelAtLeast(pathLevel({ config: { writes: new Set(writes), hidden: null, access: { kind, root, grants: [] } } }, 'config', path), 'write');
            expect([root, kind, writes, path, on]).toEqual([root, kind, writes, path, today]);
          }
        }
      }
    }
  });
});

describe('loadConfigAccessFacts asks IAM as today\'s load does, and a grant lets it go on', () => {
  const iam = (refused: string[]) => {
    const asked: string[] = [];
    const ask = async (action: string): Promise<Verdict> => {
      asked.push(action);
      return refused.includes(action) ? { allowed: false, reason: 'project_role_insufficient' } : { allowed: true, reason: 'role' };
    };
    return { asked, ask };
  };
  const targets = ['skills/a/SKILL.md', 'agents/x.yaml', 'skills/b/SKILL.md', 'tools/t.ts', 'agents'];
  const access = (grants: FolderGrant[] = []): ConfigAccessFacts => ({ kind: 'person', root: 'kortix.yaml', grants });

  test('no grant: the same questions, in the same order, and the same first path below write', async () => {
    for (const refused of [[], [AGENT], [SKILL], [FILE], [AGENT, FILE]]) {
      const today = iam(refused);
      const on = iam(refused);
      const was = await loadConfigWriteFacts(targets, today.ask);
      const now = await loadConfigAccessFacts(targets, on.ask, access());
      expect([refused, on.asked]).toEqual([refused, today.asked]);
      const below = (facts: ConfigPathFacts) => targets.find((path) => !pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write'));
      expect([refused, below(now.facts)]).toEqual([refused, below(was.facts)]);
      expect([...now.verdicts]).toEqual([...was.verdicts]);
    }
  });

  test('a grant on the refused path: it reaches write, the load goes on to the next path', async () => {
    const { asked, ask } = iam([AGENT]);
    const { facts, verdicts } = await loadConfigAccessFacts(targets, ask, access([{ path: '/Agents/x.yaml', level: 'write', principalType: 'user', principalId: 'ana' }]));
    expect(asked).toEqual([SKILL, AGENT, FILE]);
    expect(verdicts.get(AGENT)).toEqual({ allowed: false, reason: 'project_role_insufficient' });
    // `agents` (a file named as the folder) has no grant: the first path below write.
    expect(targets.find((path) => !pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write'))).toBe('agents');
  });
});

describe('levelTreePath: a path of the agents folder takes its agent file\'s level', () => {
  test('the agent file, its prompt and its folder take /Agents/<n>.yaml; `agents` takes /Agents; every other path its own tree path', () => {
    expect(levelTreePath('agents/alpha.yaml', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('agents/alpha.yml', 'kortix.yaml')).toBe('/Agents/alpha.yml');
    expect(levelTreePath('agents/alpha.md', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('agents/alpha/prompt.md', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('agents/sub/alpha.yaml', 'kortix.yaml')).toBe('/Agents/sub.yaml');
    expect(levelTreePath('agents', 'kortix.yaml')).toBe('/Agents');
    expect(levelTreePath('agents/.hidden', 'kortix.yaml')).toBe('/Agents');
    expect(levelTreePath('agentsmith/alpha.md', 'kortix.yaml')).toBe('/Config/agentsmith/alpha.md');
    expect(levelTreePath('skills/triage/SKILL.md', 'kortix.yaml')).toBe('/Skills/triage/SKILL.md');
    expect(levelTreePath('prompts/x.md', 'kortix.yaml')).toBe('/Config/prompts/x.md');
    // The Files tree still shows the prompt where treePath puts it.
    expect(treePath('agents/alpha.md', 'kortix.yaml')).toBe('/Config/agents/alpha.md');
    expect(levelTreeOf('/Config/agents/alpha.md', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(levelTreeOf('/Config/agents', 'kortix.yaml')).toBe('/Agents');
    expect(levelTreeOf('/Config/prompts/x.md', 'kortix.yaml')).toBe('/Config/prompts/x.md');
    expect(levelTreeOf('/Agents', 'kortix.yaml')).toBe('/Agents');
  });

  test('a /Config grant never opens an agent\'s prompt; its agent file\'s grant does; the closed-agent scope hides it', () => {
    const facts = { writes: new Set<string>(), hidden: null };
    const grant = (path: string): FolderGrant[] => [{ path, level: 'write', principalType: 'user', principalId: 'ana' }];
    const person = (grants: FolderGrant[], fileRead = false): ConfigAccessFacts => ({ kind: 'person', root: 'kortix.yaml', grants, fileRead });
    for (const path of ['agents/alpha.md', 'agents/alpha/prompt.md']) {
      expect([path, configAccessLevel(path, facts, person(grant('/Config')))]).toEqual([path, 'read']);
      expect([path, configAccessLevel(path, facts, person(grant('/Config/agents')))]).toEqual([path, 'read']);
      expect([path, configAccessLevel(path, facts, person(grant('/Agents/alpha.yaml')))]).toEqual([path, 'write']);
      const hidden = { writes: new Set<string>(), hidden: () => true };
      expect([path, configAccessLevel(path, hidden, person(grant('/Config')))]).toEqual([path, 'none']);
      expect([path, configAccessLevel(path, hidden, person(grant('/Agents/alpha.yaml')))]).toEqual([path, 'write']);
    }
  });
});

describe('the seed invariant: a seeded agent\'s level equals its live level, at every path, for every action set', () => {
  const READ = 'project.file.read';
  // The agent is `alpha`. A skill remove also needs write on `agents` (configWriteTargets): the skill-remove target.
  const layouts: Array<{ root: string; agentFile: string; paths: string[] }> = [
    {
      root: 'kortix.yaml',
      agentFile: 'agents/alpha.yaml',
      paths: [
        'agents',
        'agents/alpha.yaml',
        'agents/alpha.md',
        'agents/alpha/prompt.md',
        'agents/beta.yaml',
        'agents/beta.md',
        ...writeTargetsOf('skills/triage/SKILL.md', 'remove'),
        'skills/triage',
        'skills',
        'prompts/x.md',
        'workflows/daily.md',
        'kortix.yaml',
      ],
    },
    {
      // A root in a folder: its agents folder is `config/agents`; the repository root's `agents` folder stays an agents folder too.
      root: 'config/kortix.yaml',
      agentFile: 'config/agents/alpha.yaml',
      paths: [
        'config/agents',
        'config/agents/alpha.yaml',
        'config/agents/alpha.md',
        'config/agents/alpha/prompt.md',
        'config/agents/beta.yaml',
        'config/agents/notes/x.yaml',
        'agents',
        'agents/alpha.md',
        ...writeTargetsOf('skills/triage/SKILL.md', 'remove'),
        'skills/triage',
        'config/skills/x.md',
        'config/workflows/daily.md',
        'prompts/x.md',
        'config/kortix.yaml',
      ],
    },
  ];
  const combos = subsets([AGENT, SKILL, FILE, READ, 'automerge']);

  for (const { root, agentFile, paths } of layouts) {
    test(`root ${root}: ${paths.length} paths × ${combos.length} action sets (agent.write, skill.write, file.write, file.read, automerge)`, () => {
      expect(levelTreePath(agentFile, root)).toBe('/Agents/alpha.yaml');
      for (const held of combos) {
        const may = (action: string) => held.includes(action);
        const automerge = held.includes('automerge');
        const seededGrants = agentSeedGrants(agentSeedLevels(may, automerge), levelTreePath(agentFile, root)).map(
          (g): FolderGrant => ({ ...g, principalType: 'agent', principalId: 'sa-alpha' }),
        );
        const seeded: ConfigAccessFacts = { kind: 'agent', root, grants: seededGrants, seeded: true };
        // The live agent rule, the automerge term included (agentSeedLevels): a write action counts with automerge only.
        const live: ConfigAccessFacts = { kind: 'agent', root, grants: [], fileRead: may(READ) };
        const liveWrites = new Set([AGENT, SKILL, FILE].filter((a) => may(a) && automerge));
        for (const path of paths) {
          const atSeed = configAccessLevel(path, { writes: new Set(held), hidden: null }, seeded);
          const atLive = configAccessLevel(path, { writes: liveWrites, hidden: null }, live);
          expect([root, path, held, atSeed]).toEqual([root, path, held, atLive]);
        }
      }
    });
  }

  test('root in a folder: its agents folder takes its agent files\' level, as `agents` does beside kortix.yaml', () => {
    const root = 'config/kortix.yaml';
    expect(levelTreePath('config/agents', root)).toBe('/Agents');
    expect(levelTreePath('config/agents/alpha.md', root)).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('config/agents/alpha/prompt.md', root)).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('config/agentsmith/a.md', root)).toBe('/Config/config/agentsmith/a.md');
    expect(levelTreeOf('/Config/config/agents/alpha.md', root)).toBe('/Agents/alpha.yaml');
    expect(treePath('config/agents/alpha.md', root)).toBe('/Config/config/agents/alpha.md');
  });
});

describe('a workspace key\'s scope caps what a config grant gives', () => {
  const grants: FolderGrant[] = [{ path: '/Config/workflows', level: 'write', principalType: 'user', principalId: 'ana' }];
  const facts = { writes: new Set<string>(), hidden: null };

  test('no key scope: the grant gives write; a scope without the write action: read at most; with it: write', () => {
    const person = (keyScopes?: ConfigAccessFacts['keyScopes']): ConfigAccessFacts => ({ kind: 'person', root: 'kortix.yaml', grants, ...(keyScopes ? { keyScopes } : {}) });
    expect(configAccessLevel('workflows/x.md', facts, person())).toBe('write');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.read', 'project.gitops.push'] }))).toBe('read');
    expect(configAccessLevel('workflows/x.md', facts, person({ preset: 'read' }))).toBe('read');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.write'] }))).toBe('write');
    expect(grantWithinScope('manage', AGENT, { permissions: ['workspace.read'] })).toBe('read');
    expect(grantWithinScope('read', AGENT, { permissions: ['workspace.read'] })).toBe('read');
    expect(grantWithinScope('manage', AGENT, null)).toBe('manage');
  });
});

describe('configShareLevel: the read scope and the key scope', () => {
  const may = holds(AGENT, 'project.file.read');
  const person = (grants: FolderGrant[] = [], keyScopes?: ConfigAccessFacts['keyScopes']) => ({ kind: 'person' as const, grants, ...(keyScopes ? { keyScopes } : {}) });
  const self: FolderGrant[] = [{ path: '/Agents', level: 'manage', principalType: 'user', principalId: 'ana' }];

  test('a closed agent\'s file: none by the rule, a grant opens it; /Agents while an agent is closed: write by the rule, never manage', () => {
    expect(configShareLevel('/Agents/hidden.yaml', 'kortix.yaml', may, person())).toBe('manage');
    expect(configShareLevel('/Agents/hidden.yaml', 'kortix.yaml', may, person(), { closed: true, holdsClosed: false })).toBe('none');
    expect(configShareLevel('/Agents/hidden.yaml', 'kortix.yaml', may, person(self), { closed: true, holdsClosed: false })).toBe('manage');
    expect(configShareLevel('/Agents', 'kortix.yaml', may, person(), { closed: false, holdsClosed: true })).toBe('write');
    expect(configShareLevel('/Agents', 'kortix.yaml', may, person())).toBe('manage');
  });

  test('a key scope without the path\'s write action: the grant gives read at most', () => {
    expect(configShareLevel('/Agents/alpha.yaml', 'kortix.yaml', holds(), person(self, { permissions: ['workspace.read'] }))).toBe('read');
    expect(configShareLevel('/Agents/alpha.yaml', 'kortix.yaml', holds(), person(self, { permissions: [AGENT] }))).toBe('manage');
  });
});
