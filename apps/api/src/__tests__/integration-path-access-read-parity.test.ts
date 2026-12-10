/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): config reads at parity through the
 * Drive-style level (Drive-style Access Plan A4.1, PR5).
 *
 * Two workspaces hold the same split config, served from their config
 * volume: `path_access` off in one, on in the other. With it on, the read
 * scope (projects/lib/project-resources.ts) asks the path level
 * (iam/path-access.ts): a path is none, and answers 404 naming no path, where
 * the agent and skill scope hides it and no config grant opens it. The agent
 * `closed` and the skill `notes` are granted to the owner only, so every
 * other account member is scoped out of them.
 *
 * Every principal reads the same 16 surfaces of both workspaces: file
 * content, raw, history and commits, the folder listing and the archive, the
 * project detail, an agent's config and capabilities, the config versions. Each answer is the same with the flag off and on: the
 * status and the paths and names the body lists. Principals: the owner, a
 * manager, a viewer (reads files), a member (no file read), a service
 * account, a governed agent session, My Kortix (a session that acts as its
 * person). The held diff and merge (`hiddenInHeldChange`) run in the suites
 * `integration-config-held-scope` and `integration-config-held-scope-fail-closed`
 * with `KORTIX_PATH_ACCESS=on`.
 *
 * No route writes a config grant yet. The second test stores some by hand
 * (`object_type = 'config'`): with the flag on, a grant to a person or a team
 * opens a path the scope hides; with it off, it opens nothing; a Files grant
 * (`object_type = 'folder'`) of the same path never opens it. Every fixture
 * is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, accountMembers, iamPolicies, iamRoleActions, iamRoles, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { config } = await import('../config');
const { resolveFeatureFlag } = await import('../feature-flags/registry');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { upsertResourceGrant } = await import('../iam');
const { createAccountToken } = await import('../repositories/account-tokens');
const { createServiceAccount } = await import('../repositories/service-accounts');
const { resetConfigSourceWarnings } = await import('../projects/config-source');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-read-parity-' });
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-read-parity');
  fake.install();
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
});
afterAll(() => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  fake.uninstall();
  fx.remove();
});

const agentFile = (name: string) => `agents:\n  ${name}:\n    description: Synthetic ${name}.\n    prompt: You are ${name}.\n    tools: "*"\n`;
const SKILL_MD = (name: string) => `---\nname: ${name}\ndescription: Synthetic ${name}.\n---\n\n# ${name}\n`;

/** The config of both workspaces, split: each agent in its own file, the root imports `agents/`. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': ['default_agent: open', 'imports:', '  - agents/', 'skills:', '  notes: skills/notes', '  triage: skills/triage', ''].join('\n'),
  'agents/open.yaml': agentFile('open'),
  'agents/closed.yaml': agentFile('closed'),
  'agents/worker.yaml': agentFile('worker'),
  'skills/notes/SKILL.md': SKILL_MD('notes'),
  'skills/notes/references/a.md': 'Synthetic reference.\n',
  'skills/triage/SKILL.md': SKILL_MD('triage'),
  'workflows/daily.md': '# daily\n',
};

/** The surfaces every principal reads, relative to `/v1/projects/:id/`. */
const READS = [
  'files/content?path=skills/notes/SKILL.md',
  'files/content?path=skills/notes/references/a.md',
  'files/raw?path=skills/notes/SKILL.md',
  'files/history?path=skills/notes/SKILL.md',
  'commits?path=skills/notes/SKILL.md',
  'files?path=skills',
  'files?path=skills/notes',
  'files/archive?path=skills',
  'files/content?path=agents/closed.yaml',
  'files/content?path=agents/open.yaml',
  'files/content?path=workflows/daily.md',
  'detail',
  'agents/closed/config',
  'agents/open/config',
  'agents/closed/capabilities',
  'config/versions',
];

const PRINCIPALS = ['owner', 'manager', 'viewer', 'member', 'sa', 'agent', 'borrowed'] as const;
type Principal = (typeof PRINCIPALS)[number];

/** A new account member of `w` with `role`: a system project role, or a custom project role of `actions`. */
async function person(w: Workspace, role: { projectRole: 'manager' | 'member' } | { actions: string[] }): Promise<{ userId: string; token: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`read-parity-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if ('projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  else {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `read-parity-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-read-parity' })).secretKey };
}

/** A `kortix_sa_` bearer whose project role reads the project and its files. */
async function serviceAccount(w: Workspace): Promise<string> {
  const sa = await createServiceAccount({ accountId: w.accountId, name: `read-parity-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `read-parity-sa-${roleId.slice(0, 8)}`, name: 'Synthetic service role', scopeType: 'project' });
  await db.insert(iamRoleActions).values(['project.read', 'project.file.read', 'project.gitops.read'].map((action) => ({ roleId, action })));
  await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: sa.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
  clearAuthorizeCaches();
  return sa.secret;
}

/** A workspace with `CONFIG` on git and on its volume, `path_access` as given; `closed` and `notes` granted to the owner only. */
async function readWorkspace(pathAccess: boolean) {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: pathAccess } } }).where(eq(projects.projectId, w.projectId));
  resetConfigSourceWarnings();
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
  expect(resolveFeatureFlag(row!.metadata, 'path_access')).toBe(pathAccess);
  for (const [resourceType, resourceId] of [['agent', 'closed'], ['skill', 'notes']] as const) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType, resourceId, principalType: 'member', principalId: w.owner, grantedBy: w.owner });
  }
  const manager = await person(w, { projectRole: 'manager' });
  const tokens: Record<Principal, () => Promise<string>> = {
    owner: async () => w.token,
    manager: async () => manager.token,
    viewer: async () => (await person(w, { actions: ['project.read', 'project.file.read'] })).token,
    member: async () => (await person(w, { projectRole: 'member' })).token,
    sa: async () => serviceAccount(w),
    agent: async () => (await fx.agentSession(w, w.owner, ['project.file.read', 'project.gitops.read'])).bearer.token,
    // My Kortix acts as its person: the manager, scoped out of `closed` and `notes`.
    borrowed: async () => (await fx.myKortixSession(w, manager.userId)).bearer.token,
  };
  return { w, tokens, manager };
}

/**
 * The paths and names a JSON body lists, sorted: what the scope can add or
 * take away. Ids and times differ between workspaces and are left out, so is
 * the workspace's own name, and so are the feature flags (`path_access` is
 * the one difference the two workspaces are made with).
 */
function listed(body: unknown, w: Workspace): string[] {
  const out = new Set<string>();
  const walk = (value: unknown, key: string | null) => {
    if (key && /feature|flag/i.test(key)) return;
    if (Array.isArray(value)) value.forEach((v) => walk(v, key));
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, k);
    else if (typeof value === 'string' && (key === 'path' || key === 'name' || key === 'agent' || key === 'slug')) out.add(`${key}=${value.replaceAll(w.label, '<workspace>')}`);
  };
  walk(body, null);
  return [...out].sort();
}

/** One read as the parity compares it: the status, and what the body lists (JSON) or its text. */
async function readAs(w: Workspace, token: string, read: string): Promise<[string, number, unknown]> {
  const res = await app.request(`/v1/projects/${w.projectId}/${read}`, { headers: { Authorization: `Bearer ${token}` } });
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('json')) return [read, res.status, listed(await res.json(), w)];
  if (read.startsWith('files/archive')) {
    await res.arrayBuffer();
    return [read, res.status, null];
  }
  return [read, res.status, await res.text()];
}

describe('path_access on: config reads answer through the level, exactly as today', () => {
  test('every principal × every read surface: the same status and the same listed paths, flag off and on', async () => {
    const off = await readWorkspace(false);
    const on = await readWorkspace(true);
    const answers: Record<'off' | 'on', Array<[Principal, ...[string, number, unknown]]>> = { off: [], on: [] };
    for (const principal of PRINCIPALS) {
      const tokens = { off: await off.tokens[principal](), on: await on.tokens[principal]() };
      for (const read of READS) {
        answers.off.push([principal, ...(await readAs(off.w, tokens.off, read))]);
        answers.on.push([principal, ...(await readAs(on.w, tokens.on, read))]);
      }
    }
    expect(answers.on).toEqual(answers.off);

    // The table is not vacuous: the scope hid paths from some principals and not from others, with the flag on.
    const status = (principal: Principal, read: string) => answers.on.find(([p, r]) => p === principal && r === read)![2];
    // The owner, a service account and an agent session are not scoped.
    for (const principal of ['owner', 'sa', 'agent'] as const) {
      expect([principal, status(principal, READS[0]!), status(principal, 'files/archive?path=skills'), status(principal, 'agents/closed/config')]).toEqual([principal, 200, 200, 200]);
    }
    // An account member is: 404 on every read of the hidden skill, 403 on the archive that holds it, 404 on the hidden agent by name.
    for (const principal of ['manager', 'viewer', 'borrowed'] as const) {
      expect([principal, ...READS.slice(0, 5).map((read) => status(principal, read)), status(principal, 'files/archive?path=skills')]).toEqual([principal, 404, 404, 404, 404, 404, 403]);
      expect([principal, status(principal, 'agents/closed/config'), status(principal, 'files/content?path=workflows/daily.md')]).toEqual([principal, 404, 200]);
      // Today the scope hides no file of a split agent (its own file holds its block, as the shared manifest
      // did, and stays readable); with the flag on, the same.
      expect([principal, status(principal, 'files/content?path=agents/closed.yaml')]).toEqual([principal, 200]);
    }
    // A member reads no file: the route's own gate answers first, the same either way.
    expect(status('member', 'files/content?path=workflows/daily.md')).toBe(403);
    // A 404 names no path: the body of a hidden file is the body of a missing one.
    const hidden = await readAs(on.w, await on.tokens.manager(), READS[0]!);
    const missing = await readAs(on.w, await on.tokens.manager(), 'files/content?path=skills/notes/none.md');
    expect([hidden[1], hidden[2]]).toEqual([missing[1], missing[2]]);
  });
});

/** Store one grant of `level` on `path` of `w`, as a share would: `config` (the config tree) or `folder` (Files). */
async function storeGrant(w: Workspace, objectType: 'config' | 'folder', path: string, principal: { type: 'user' | 'group'; id: string }, level: 'read' | 'write') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, ${principal.type}, ${principal.id}, r.role_id, 'project', ${w.projectId}, ${objectType}, ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${`folder-${level === 'read' ? 'reader' : 'writer'}`}`);
}

describe('config grants open a path the scope hides: with path_access on only, never a Files grant', () => {
  test('a person and a team with a read grant read the hidden skill and agent; off they get 404; a folder grant of the same path opens nothing', async () => {
    // The config object type, as the migration that lets a share write config grants will add it
    // (role_assignments names its object type in kortix.object_policies). This suite's database is its own.
    await db.execute(sql`
      insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
      values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
    const reads = ['files/content?path=skills/notes/SKILL.md', 'files/content?path=skills/notes/references/a.md', 'files/history?path=skills/notes/SKILL.md', 'files/archive?path=skills', 'files/content?path=agents/closed.yaml', 'agents/closed/config'];
    const answers: Record<'off' | 'on', Record<string, number[]>> = { off: {}, on: {} };
    for (const flag of ['off', 'on'] as const) {
      const { w } = await readWorkspace(flag === 'on');
      const viewer = ['project.read', 'project.file.read'];
      const granted = await person(w, { actions: viewer });
      const inTeam = await person(w, { actions: viewer });
      const filesOnly = await person(w, { actions: viewer });
      const oneFile = await person(w, { actions: viewer });
      const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
      await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: inTeam.userId });
      for (const path of ['/Skills/notes', '/Agents/closed.yaml']) {
        await storeGrant(w, 'config', path, { type: 'user', id: granted.userId }, 'read');
        await storeGrant(w, 'config', path, { type: 'group', id: team!.groupId }, 'read');
        await storeGrant(w, 'folder', path, { type: 'user', id: filesOnly.userId }, 'read');
      }
      // One file of the skill: that file opens; the folder, its other files and its archive stay closed.
      await storeGrant(w, 'config', '/Skills/notes/SKILL.md', { type: 'user', id: oneFile.userId }, 'read');
      clearAuthorizeCaches();
      for (const [label, who] of [['user grant', granted], ['team grant', inTeam], ['folder grant', filesOnly], ['one file', oneFile]] as const) {
        const statuses: number[] = [];
        for (const read of reads) statuses.push((await readAs(w, who.token, read))[1]);
        answers[flag][label] = statuses;
      }
    }
    // The agent's own file reads today (200, see the parity test); its config by name does not.
    const closed = [404, 404, 404, 403, 200, 404];
    expect(answers.off).toEqual({ 'user grant': closed, 'team grant': closed, 'folder grant': closed, 'one file': closed });
    expect(answers.on).toEqual({
      'user grant': [200, 200, 200, 200, 200, 200],
      'team grant': [200, 200, 200, 200, 200, 200],
      'folder grant': closed,
      'one file': [200, 404, 200, 403, 200, 404],
    });
  });
});
