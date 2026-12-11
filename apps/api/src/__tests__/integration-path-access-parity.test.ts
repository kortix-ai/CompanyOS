/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories, archives in memory): the config resolver at
 * parity (Drive-style Access Plan A2.2, PR3).
 *
 * Two workspaces hold the same config, already split (each agent in
 * `agents/<name>.yaml`, the root imports `agents/`), served from their config
 * volume, with `change_request_automerge` on: `path_access` off in one, on in
 * the other. With it on, check 2 of `applyConfigChange` asks the new resolver
 * (iam/path-access.ts). Every principal sends the same 6 changes through
 * `POST /v1/projects/:id/config/changes` to both, in the same order, each on
 * the head it read. Each answer is the same with the flag off and on: the
 * HTTP status, applied, held or refused, the held reason and detail, the
 * refusal code and action.
 *
 * Principals: the owner, a manager, a custom project role that adds only
 * `project.agent.write` (and the reads and the push the route asks), a
 * member, a viewer (reads files, writes nothing), a governed agent session
 * with and without each write action and with and without
 * `project.config.automerge`, My Kortix (a session that acts as its person),
 * a `kortix_sa_` bearer and an agent key. Changes: a new, an edited and a
 * removed agent file, a skill file, a workflows file, and a root section.
 *
 * A fresh session per change, so each held change has its own change request
 * and reason.
 *
 * No route writes a config grant yet. The second test stores some by hand
 * (`object_type = 'config'`, a tree path as the object id) to prove the
 * resolver reads them only with the flag on, for a person, a team and an
 * agent, and never reads a Files grant (`object_type = 'folder'`) of the same
 * path. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { insertIntoView } = await import('./helpers/compat-views');
const { and, eq, sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, accountMembers, changeRequests, iamPolicies, iamRoleActions, iamRoles, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');
const archiveStore = await import('../config-releases/store');
const { resolveFeatureFlag } = await import('../feature-flags/registry');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { createServiceAccount, ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('path-access-parity');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-path-parity-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
// Keep background release publication off AWS while the real route saves config.
const store = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-parity');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  store.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const AGENT = 'project.agent.write';
const SKILL = 'project.skill.write';
const FILE = 'project.file.write';
const AUTOMERGE = 'project.config.automerge';
/** What every agent session reads with: the route asks `project.file.read`, the repository `project.gitops.read`. */
const AGENT_READS = ['project.file.read', 'project.gitops.read'];

/** The agent sessions: the write actions of each grant. `-m` adds `project.config.automerge`. */
const AGENT_GRANTS: Record<string, string[]> = {
  'agent-f': [FILE],
  'agent-fa': [FILE, AGENT],
  'agent-fs': [FILE, SKILL],
  'agent-as': [AGENT, SKILL],
};
for (const [key, writes] of Object.entries({ ...AGENT_GRANTS })) AGENT_GRANTS[`${key}-m`] = [...writes, AUTOMERGE];

const PRINCIPALS = ['owner', 'manager', 'agentw', 'member', 'viewer', ...Object.keys(AGENT_GRANTS), 'borrowed', 'sa', 'agentkey'];

const SKILL_MD = '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n';

/** One agent file, in the shape of the roster's agents: it grants nothing, so no write of it escalates. */
const agentFile = (name: string, description: string) =>
  `agents:\n  ${name}:\n    description: ${description}\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;

const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');

/** The config of both workspaces: split, one agent to edit and one to remove per principal. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.').replace('kortix_permissions: []', `kortix_permissions: [${AGENT}, ${FILE}]`),
  'skills/triage/SKILL.md': SKILL_MD,
};
for (const p of PRINCIPALS) {
  CONFIG[`agents/${p}-edit.yaml`] = agentFile(`${p}-edit`, 'Before.');
  CONFIG[`agents/${p}-rm.yaml`] = agentFile(`${p}-rm`, 'Removed next.');
}

/** A change one principal sends, built on the workspace's head. */
type Change = (w: Workspace, p: string) => { files: Array<{ path: string; content: string }>; removes: string[] };

const CHANGES: Record<string, Change> = {
  'new-agent': (_w, p) => ({ files: [{ path: `agents/${p}-new.yaml`, content: agentFile(`${p}-new`, 'New.') }], removes: [] }),
  'edit-agent': (_w, p) => ({ files: [{ path: `agents/${p}-edit.yaml`, content: agentFile(`${p}-edit`, `Edited by ${p}.`) }], removes: [] }),
  'remove-agent': (_w, p) => ({ files: [], removes: [`agents/${p}-rm.yaml`] }),
  skill: (_w, p) => ({ files: [{ path: 'skills/triage/SKILL.md', content: `${SKILL_MD}\nA note by ${p}.\n` }], removes: [] }),
  workflow: (_w, p) => ({ files: [{ path: `workflows/${p}.md`, content: `# ${p}\n\nA synthetic workflow.\n` }], removes: [] }),
  'root-section': (w, p) => {
    const root = fx.fileAtHead(w, 'kortix.yaml')!.replace(/project:\n {2}name: .*\n/, '');
    return { files: [{ path: 'kortix.yaml', content: `${root}project:\n  name: Synthetic ${p}\n` }], removes: [] };
  },
};

/** A new account member of `w`, its system project role (`manager`) or custom project role of `actions`, and its bearer. */
async function person(w: Workspace, role: { projectRole: 'manager' } | { actions: string[] } | null): Promise<string> {
  return (await personWithId(w, role)).bearer;
}

async function personWithId(w: Workspace, role: { projectRole: 'manager' } | { actions: string[] } | null): Promise<{ userId: string; bearer: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`parity-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if (role && 'projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  if (role && 'actions' in role) {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `parity-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId, bearer: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-parity-person' })).secretKey };
}

/** A `kortix_sa_` bearer whose project role reads files, pushes, and writes files and skills, not agents. */
async function serviceAccountBearer(w: Workspace): Promise<string> {
  const sa = await createServiceAccount({ accountId: w.accountId, name: `parity-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `parity-sa-${roleId.slice(0, 8)}`, name: 'Synthetic service role', scopeType: 'project' });
  await db.insert(iamRoleActions).values(['project.read', 'project.file.read', 'project.gitops.push', FILE, SKILL].map((action) => ({ roleId, action })));
  await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: sa.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
  clearAuthorizeCaches();
  return sa.secret;
}

/** An agent key of `worker` (a workspace key that acts as its service account, no session): it may write files and agents, and automerge. */
async function agentKey(w: Workspace): Promise<string> {
  const token = await createAccountToken({
    accountId: w.accountId,
    userId: w.owner,
    projectId: w.projectId,
    name: 'synthetic-agent-key',
    agentGrant: { agent: 'worker', permissions: [...AGENT_READS, FILE, AGENT, AUTOMERGE], connectors: [], env: [], apps: [] },
    serviceAccountId: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }),
  });
  return token.secretKey;
}

/** How a principal gets its bearer for one change: a fixed one, or a fresh session per change (its own held change). */
type Bearer = () => Promise<{ token: string; sessionId: string | null }>;

async function principalsOf(w: Workspace): Promise<Record<string, Bearer>> {
  const fixed = (token: string): Bearer => async () => ({ token, sessionId: null });
  const out: Record<string, Bearer> = {
    owner: fixed(w.token),
    manager: fixed(await person(w, { projectRole: 'manager' })),
    agentw: fixed(await person(w, { actions: ['project.read', 'project.file.read', 'project.gitops.push', AGENT] })),
    member: fixed(await person(w, null)),
    viewer: fixed(await person(w, { actions: ['project.read', 'project.file.read'] })),
    borrowed: async () => {
      const { sessionId, bearer } = await fx.myKortixSession(w, w.owner);
      return { token: bearer.token, sessionId };
    },
    sa: fixed(await serviceAccountBearer(w)),
    agentkey: fixed(await agentKey(w)),
  };
  for (const [key, writes] of Object.entries(AGENT_GRANTS)) {
    out[key] = async () => {
      const { sessionId, bearer } = await fx.agentSession(w, w.owner, [...AGENT_READS, ...writes]);
      return { token: bearer.token, sessionId };
    };
  }
  return out;
}

/** A workspace with `CONFIG` on git and on its volume, automerge on, `path_access` as given. */
async function parityWorkspace(pathAccess: boolean) {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: pathAccess } } })
    .where(eq(projects.projectId, w.projectId));
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
  expect(resolveFeatureFlag(row!.metadata, 'path_access')).toBe(pathAccess);
  return { w, principals: await principalsOf(w) };
}

/** What a write answered, as the parity compares it. */
interface Answer {
  principal: string;
  change: string;
  status: number;
  outcome: unknown;
  code: unknown;
  action: unknown;
  /** A held change's reason and detail (its change request's record). */
  held: { reason: string; detail: string | null } | null;
}

async function send(w: Workspace, bearer: Bearer, principal: string, change: string): Promise<Answer> {
  const { token, sessionId } = await bearer();
  const body = { base: fx.headOf(w), message: `synthetic: ${change} by ${principal}`, ...CHANGES[change]!(w, principal) };
  const r = await call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, body);
  let held: Answer['held'] = null;
  if (r.status === 202 && sessionId) {
    const [cr] = await db
      .select({ metadata: changeRequests.metadata })
      .from(changeRequests)
      .where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.headRef, `held:${sessionId}`)));
    const record = (cr?.metadata as { held_change?: { reason: string; detail: string | null } } | undefined)?.held_change;
    held = record ? { reason: record.reason, detail: record.detail ?? null } : null;
  }
  return { principal, change, status: r.status, outcome: r.body.status ?? null, code: r.body.code ?? null, action: r.body.action ?? null, held };
}

describe('path_access on: check 2 answers through the Drive-style resolver, exactly as today', () => {
  let off: Awaited<ReturnType<typeof parityWorkspace>>;
  let on: Awaited<ReturnType<typeof parityWorkspace>>;
  const withFlag: Answer[] = [];
  beforeAll(async () => {
    off = await parityWorkspace(false);
    on = await parityWorkspace(true);
  });

  // Keep the original write order on each head, with a separate deadline per principal.
  for (const principal of PRINCIPALS) {
    test(`${principal}: every change has the same answer with the flag off and on`, async () => {
      for (const change of Object.keys(CHANGES)) {
        const without = await send(off.w, off.principals[principal]!, principal, change);
        const withAccess = await send(on.w, on.principals[principal]!, principal, change);
        expect(withAccess).toEqual(without);
        withFlag.push(withAccess);
      }
    });
  }

  test('applied, held, and refused outcomes are not vacuous', () => {
    // The table is not vacuous: check 2 decided for people, service accounts and agents, with the flag on too.
    const at = (principal: string, change: string) => {
      const a = withFlag.find((x) => x.principal === principal && x.change === change)!;
      return { status: a.status, outcome: a.outcome, code: a.code, action: a.action, held: a.held };
    };
    // Saved: the owner and the manager everywhere; My Kortix as its owner, automerge on.
    for (const change of Object.keys(CHANGES)) {
      expect([change, at('owner', change).status, at('manager', change).status, at('borrowed', change).status]).toEqual([change, 200, 200, 200]);
    }
    // A person who writes agents only: agent files save; check 2 refuses the skill and the workflow; check 3 the root section.
    expect(at('agentw', 'new-agent')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agentw', 'remove-agent')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agentw', 'skill')).toMatchObject({ status: 403, outcome: 'refused', action: SKILL });
    expect(at('agentw', 'workflow')).toMatchObject({ status: 403, outcome: 'refused', action: FILE });
    expect(at('agentw', 'root-section')).toMatchObject({ status: 403, action: 'project.settings.write' });
    // A service account without project.agent.write: check 2 refuses a new and a removed agent file.
    expect(at('sa', 'new-agent')).toMatchObject({ status: 403, outcome: 'refused', action: AGENT });
    expect(at('sa', 'remove-agent')).toMatchObject({ status: 403, outcome: 'refused', action: AGENT });
    expect(at('sa', 'skill')).toMatchObject({ status: 200, outcome: 'applied' });
    // An agent that may automerge: check 2 holds what its list lacks and saves what it holds.
    expect(at('agent-f-m', 'skill')).toMatchObject({ status: 202, outcome: 'held', held: { reason: 'agent_scope_insufficient', detail: expect.stringContaining('skill') } });
    expect(at('agent-f-m', 'new-agent')).toMatchObject({ status: 202, held: { reason: 'agent_scope_insufficient', detail: expect.stringContaining('agent') } });
    expect(at('agent-f-m', 'workflow')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agent-fs-m', 'skill')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agent-fa-m', 'remove-agent')).toMatchObject({ status: 200, outcome: 'applied' });
    // An agent that may not automerge: held, the reason is the first check that refused (else automerge).
    expect(at('agent-f', 'skill')).toMatchObject({ status: 202, held: { reason: 'agent_scope_insufficient' } });
    expect(at('agent-fs', 'skill')).toMatchObject({ status: 202, held: { reason: 'automerge' } });
    // The route's own gates answer first, the same either way.
    expect(at('member', 'workflow').status).toBe(403);
    expect(at('viewer', 'workflow')).toMatchObject({ status: 403, action: 'project.gitops.push' });
    expect(at('agent-as', 'workflow').status).toBe(403);
    // An agent key names no session: a change it may not save cannot be held.
    expect(at('agentkey', 'workflow')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agentkey', 'skill')).toMatchObject({ status: 403, code: 'config_hold_needs_session' });
  });
});

/** Store one grant of `level` on `path` of `w` for a principal, as a share would: `config` (the config tree) or `folder` (Files). */
async function storeGrant(w: Workspace, objectType: 'config' | 'folder', path: string, principal: { type: 'user' | 'group' | 'service_account'; id: string }, level: 'read' | 'write') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, ${principal.type}, ${principal.id}, r.role_id, 'project', ${w.projectId}, ${objectType}, ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${`folder-${level === 'read' ? 'reader' : 'writer'}`}`);
}

describe('config grants: read only with path_access on, never a Files grant', () => {
  test('a person, a team and an agent with a config grant save where their rule reads, flag on only; a folder grant of the same path opens nothing', async () => {
    // The config object type, as the migration that lets a share write config grants will add it (role_assignments
    // names its object type in kortix.object_policies). This suite's database is its own.
    await db.execute(sql`
      insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
      values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
    const WRITES_AGENTS = ['project.read', 'project.file.read', 'project.gitops.push', AGENT];
    const answers: Record<'off' | 'on', Array<[string, number, unknown]>> = { off: [], on: [] };
    for (const flag of ['off', 'on'] as const) {
      const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
      await db
        .update(projects)
        .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: flag === 'on' } } })
        .where(eq(projects.projectId, w.projectId));
      const granted = await personWithId(w, { actions: WRITES_AGENTS });
      const inTeam = await personWithId(w, { actions: WRITES_AGENTS });
      const filesOnly = await personWithId(w, { actions: WRITES_AGENTS });
      const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
      await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: inTeam.userId });
      const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
      await storeGrant(w, 'config', '/Config/workflows', { type: 'user', id: granted.userId }, 'write');
      await storeGrant(w, 'config', '/Config/workflows', { type: 'group', id: team!.groupId }, 'write');
      await storeGrant(w, 'folder', '/Config/workflows', { type: 'user', id: filesOnly.userId }, 'write');
      await storeGrant(w, 'config', '/Skills/triage', { type: 'service_account', id: worker }, 'write');
      // A read grant does not raise a rule that reads.
      await storeGrant(w, 'config', '/Skills', { type: 'user', id: granted.userId }, 'read');
      clearAuthorizeCaches();
      const write = async (label: string, token: string, path: string) => {
        const r = await call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
          base: fx.headOf(w),
          message: `synthetic: ${label}`,
          files: [{ path, content: `# ${label}\n` }],
          removes: [],
        });
        answers[flag].push([label, r.status, r.body.action ?? r.body.status ?? null]);
      };
      await write('user grant', granted.bearer, 'workflows/user.md');
      await write('user grant, other folder', granted.bearer, 'tools/user.ts');
      await write('read grant', granted.bearer, 'skills/triage/user.md');
      await write('team grant', inTeam.bearer, 'workflows/team.md');
      await write('folder grant', filesOnly.bearer, 'workflows/files.md');
      const { bearer } = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE, AUTOMERGE]);
      await write('agent grant', bearer.token, 'skills/triage/agent.md');
    }
    expect(answers.off).toEqual([
      ['user grant', 403, FILE],
      ['user grant, other folder', 403, FILE],
      ['read grant', 403, SKILL],
      ['team grant', 403, FILE],
      ['folder grant', 403, FILE],
      ['agent grant', 202, 'held'],
    ]);
    expect(answers.on).toEqual([
      ['user grant', 200, 'applied'],
      ['user grant, other folder', 403, FILE],
      ['read grant', 403, SKILL],
      ['team grant', 200, 'applied'],
      ['folder grant', 403, FILE],
      ['agent grant', 200, 'applied'],
    ]);
  });
});
