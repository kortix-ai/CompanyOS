/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories, archives in memory): what a person who
 * creates through a create permission, but may not write, gives (Drive-style
 * Access Plan AD89; Strix findings 6 and 7 of PR #14665).
 *
 * One workspace with `path_access` on, in the one-file layout (AD91): the
 * root imports `agents/` and each connector's own file
 * (`connectors/<slug>/connector.yaml`). A new connector is its own file and
 * its import entry, which asks `project.connector.create`. Principals: CREATOR, a member (it holds
 * `project.agent.create` and `project.connector.create`) who also reads files
 * and pushes; READER, the same and `project.secret.read`. Neither holds
 * `project.agent.write` or `project.connector.write`. A workspace secret
 * `EXAMPLE_TOKEN` exists, open to everyone in the workspace.
 *
 * - Finding 6: a new agent may declare lines only within the creator's own
 *   reach. `secrets: all`, `connectors: all`, `apps: all` and a permission
 *   the creator lacks are held as a suggestion. On the second save of the
 *   creator's own file, the manage the creation gave them changes no line
 *   beyond that reach either; a description edit still saves.
 * - Finding 7: a new connector binds (`auth.secret`) only a secret the
 *   creator may read. CREATOR's binding is held, also when it is added on a
 *   later save of their own connector file; READER's saves.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, git } = await import('./helpers/config-volume-write-refusal');
const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
const { join } = await import('node:path');
const { tmpdir } = await import('node:os');
const { syncProjectConnectors } = await import('../connectors/sync');
const { invalidateProjectMirror } = await import('../projects/git/mirror');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { and, eq } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, changeRequests, connectorConnections, connectors, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');
const archiveStore = await import('../config-releases/store');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { agentFile, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { allowAgentsToConfigureOthers, KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { listConfigGrants } = await import('../iam/path-access');
const { connectorServerBeyondAgent, declaredServerMoves } = await import('../projects/config-source/creator-reach');
const { ensureProjectDrive } = await import('../drives/service');
const { sql } = await import('drizzle-orm');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('path-access-creator-reach');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-creator-reach-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
const store = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());

const READS = ['project.read', 'project.file.read', 'project.gitops.push'];

/** One connector in its own file: an MCP server, with a secret bound or none. */
const connectorFile = (slug: string, secret: string | null) =>
  [
    'connectors:',
    `  - slug: ${slug}`,
    '    provider: mcp',
    '    url: https://tools.example.test/mcp',
    '    auth:',
    `      type: ${secret ? 'bearer' : 'none'}`,
    ...(secret ? [`      secret: ${secret}`] : []),
    '',
  ].join('\n');

/** A connector's own file (AD91). */
const own = (slug: string) => `connectors/${slug}/connector.yaml`;

const CONFIG: Record<string, string> = {
  'kortix.yaml': ['default_agent: worker', 'imports:', '  - agents/', `  - ${own('example-base')}`, ''].join('\n'),
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.'),
  [own('example-base')]: connectorFile('example-base', null),
};

let w: Workspace;
let creator = '';
let creatorId = '';
let reader = '';
/** A second creator with no open suggestion: the connector route reads kortix.yaml through a suggestion and joins it. */
let routeCreator = '';

async function save(bearer: string, path: string, content: string) {
  return saveFiles(bearer, [{ path, content }]);
}

/**
 * A new connector, as AD91 lays it out: its own file, and its entry in the
 * root's `imports:`. A held one is closed after it is read: every such change
 * writes `kortix.yaml`, and an open suggestion of the same author would make
 * the author's next one 409 `held_change_overlap`.
 */
async function addConnector(bearer: string, slug: string, content: string) {
  const root = fx.fileAtHead(w, 'kortix.yaml')!;
  const entry = `  - ${own(slug)}\n`;
  const withEntry = root.includes(entry) ? root : root.replace('  - agents/\n', `  - agents/\n${entry}`);
  const result = await saveFiles(bearer, [
    { path: 'kortix.yaml', content: withEntry },
    { path: own(slug), content },
  ]);
  if (result.outcome === 'held' && result.crId) {
    const closed = await call({ ...w, token: bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${result.crId}/close`, {});
    expect(closed.status).toBe(200);
  }
  return result;
}

async function saveFiles(bearer: string, files: Array<{ path: string; content: string }>) {
  const body = { base: fx.headOf(w), message: `synthetic: ${files.map((f) => f.path).join(', ')}`, files, removes: [] };
  const r = await call({ ...w, token: bearer }, 'POST', `/v1/projects/${w.projectId}/config/changes`, body);
  return {
    status: r.status,
    outcome: r.body.status ?? null,
    code: r.body.code ?? null,
    reason: (r.body.reason as { text?: string } | undefined)?.text ?? null,
    crId: (r.body.change_request as { cr_id?: string } | undefined)?.cr_id ?? null,
  };
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-creator-reach');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: true } } })
    .where(eq(projects.projectId, w.projectId));
  const made = await personWithId(w, { actions: READS }, 'creator');
  [creator, creatorId] = [made.bearer, made.userId];
  reader = (await personWithId(w, { actions: [...READS, 'project.secret.read'] }, 'reader')).bearer;
  routeCreator = (await personWithId(w, { actions: READS }, 'route-creator')).bearer;
  const secret = await call(w, 'POST', `/v1/projects/${w.projectId}/secrets`, { name: 'EXAMPLE_TOKEN', value: 'synthetic-value', strategy: 'broker', consumer: 'connector' });
  expect(secret.status).toBe(200);
}, 120_000);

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

const HELD = { status: 202, outcome: 'held' };
const APPLIED = { status: 200, outcome: 'applied' };
/** An agent file of `name` with `lines` in place of the empty grant lines. */
const agentWith = (name: string, lines: Record<string, string>, description = 'Made by a member.') => {
  let text = agentFile(name, description);
  for (const [key, value] of Object.entries(lines)) text = text.replace(new RegExp(`${key}: \\[\\]`), `${key}: ${value}`);
  return text;
};

describe('a new agent declares lines within its creator\'s reach (finding 6)', () => {
  test('an agent with no lines saves', async () => {
    expect(await save(creator, 'agents/helper.yaml', agentFile('helper', 'Made by a member.'))).toMatchObject(APPLIED);
  });

  test('secrets all, connectors all, apps all, or a permission the creator lacks → held each', async () => {
    expect(await save(creator, 'agents/greedy-secrets.yaml', agentWith('greedy-secrets', { secrets: 'all' }))).toMatchObject(HELD);
    expect(await save(creator, 'agents/greedy-connectors.yaml', agentWith('greedy-connectors', { connectors: 'all' }))).toMatchObject(HELD);
    expect(await save(creator, 'agents/greedy-apps.yaml', agentFile('greedy-apps', 'Made by a member.').replace('    secrets: []\n', '    secrets: []\n    apps: all\n'))).toMatchObject(HELD);
    expect(await save(creator, 'agents/greedy-perms.yaml', agentWith('greedy-perms', { kortix_permissions: '[project.agent.write]' }))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'agents/greedy-secrets.yaml')).toBeFalsy();
  });

  test('a connector the workspace has is within reach: the agent saves', async () => {
    expect(await save(creator, 'agents/with-base.yaml', agentWith('with-base', { connectors: '[example-base]' }))).toMatchObject(APPLIED);
  });

  test("the creator's own file: a description edit saves; secrets all is held", async () => {
    expect(await save(creator, 'agents/helper.yaml', agentFile('helper', 'Edited.'))).toMatchObject(APPLIED);
    expect(await save(creator, 'agents/helper.yaml', agentWith('helper', { secrets: 'all' }, 'Edited.'))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'agents/helper.yaml')).toContain('secrets: []');
  });
});

describe("the creator's manage stays a creation's, whatever its source (Strix review 11)", () => {
  test("a creator who shares their agent file with themselves is refused (400 config_creator_grant); with the grant stored as a manual share, secrets all is still held; a description edit saves", async () => {
    const made = await personWithId(w, { actions: READS }, 'self-sharer');
    expect(await save(made.bearer, 'agents/self-shared.yaml', agentFile('self-shared', 'Made by a member.'))).toMatchObject(APPLIED);
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const path = '/Config/agents/self-shared.yaml';
    const share = await call({ ...w, token: made.bearer }, 'PUT', `/v1/drives/${drive.driveId}/access`, { path, principalType: 'user', principalId: made.userId, level: 'manage' });
    expect([share.status, share.body.code]).toEqual([400, 'config_creator_grant']);
    // A grant stored as a manual share before this rule (the share route stamps its caller as the granter): the
    // creator-reach rule still holds the line.
    await db.execute(sql`update kortix.role_assignments set source = 'manual', granted_by = ${made.userId}::uuid
      where principal_type = 'user' and principal_id = ${made.userId}::uuid and object_type = 'config' and object_id = ${path}`);
    expect((await listConfigGrants(w.projectId)).find((g) => g.principalId === made.userId && g.path === path)).toMatchObject({ source: 'manual', level: 'manage' });
    const held = await save(made.bearer, 'agents/self-shared.yaml', agentWith('self-shared', { secrets: 'all' }));
    expect(held).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'agents/self-shared.yaml')).toContain('secrets: []');
    // The held suggestion is closed: an open one of the same author would make the next save 409 `held_change_overlap`.
    expect((await call({ ...w, token: made.bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/close`, {})).status).toBe(200);
    expect(await save(made.bearer, 'agents/self-shared.yaml', agentFile('self-shared', 'Edited.'))).toMatchObject(APPLIED);
  });

  test("a creator passes their creation's manage to another member: that member's secrets all is held; the owner's manage share saves it", async () => {
    const made = await personWithId(w, { actions: READS }, 'passer');
    expect(await save(made.bearer, 'agents/passed.yaml', agentFile('passed', 'Made by a member.'))).toMatchObject(APPLIED);
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const path = '/Config/agents/passed.yaml';
    const share = (token: string, userId: string) => call({ ...w, token }, 'PUT', `/v1/drives/${drive.driveId}/access`, { path, principalType: 'user', principalId: userId, level: 'manage' });
    // The creator shares the file at manage: their creation's manage, passed on, counts for nothing beyond reach.
    const friend = await personWithId(w, { actions: READS }, 'passed-to');
    expect((await share(made.bearer, friend.userId)).status).toBe(200);
    const held = await save(friend.bearer, 'agents/passed.yaml', agentWith('passed', { secrets: 'all' }));
    expect(held).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'agents/passed.yaml')).toContain('secrets: []');
    expect((await call({ ...w, token: friend.bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/close`, {})).status).toBe(200);
    // The owner, who may write every agent, shares the same file at manage: that grant counts (AD13).
    const trusted = await personWithId(w, { actions: READS }, 'owner-shared');
    expect((await share(w.token, trusted.userId)).status).toBe(200);
    expect(await save(trusted.bearer, 'agents/passed.yaml', agentWith('passed', { secrets: 'all' }))).toMatchObject(APPLIED);
    expect(fx.fileAtHead(w, 'agents/passed.yaml')).toContain('secrets: all');
  });
});

describe("a creator's own share to a team or to the workspace counts for nothing beyond reach (Strix review 15)", () => {
  test("the creator shares their new agent with their team at manage: their secrets all is held, and the file keeps no secret", async () => {
    const made = await personWithId(w, { actions: READS }, 'team-sharer');
    expect(await save(made.bearer, 'agents/teamed.yaml', agentFile('teamed', 'Made by a member.'))).toMatchObject(APPLIED);
    const team = crypto.randomUUID();
    await db.insert(accountGroups).values({ groupId: team, accountId: w.accountId, name: 'Synthetic creator team' });
    await db.insert(accountGroupMembers).values({ groupId: team, userId: made.userId });
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const shared = await call({ ...w, token: made.bearer }, 'PUT', `/v1/drives/${drive.driveId}/access`, { path: '/Config/agents/teamed.yaml', principalType: 'group', principalId: team, level: 'manage' });
    expect(shared.status).toBe(200);
    const held = await save(made.bearer, 'agents/teamed.yaml', agentWith('teamed', { secrets: 'all' }));
    expect(held).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'agents/teamed.yaml')).toContain('secrets: []');
    expect((await call({ ...w, token: made.bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/close`, {})).status).toBe(200);
  });

  test("with stored general access, the creator gives the workspace manage on their new agent: their secrets all is held", async () => {
    const made = await personWithId(w, { actions: READS }, 'general-sharer');
    expect(await save(made.bearer, 'agents/opened.yaml', agentFile('opened', 'Made by a member.'))).toMatchObject(APPLIED);
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    const before = row!.metadata as Record<string, unknown>;
    await db
      .update(projects)
      .set({ metadata: { ...before, path_access_seed: { version: 'synthetic', at: new Date().toISOString(), general: true } } })
      .where(eq(projects.projectId, w.projectId));
    try {
      // The row a creator's general access at manage stores (AD40), made by the creator.
      await db.execute(sql`
        insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source, granted_by)
        select ${w.accountId}, 'project', ${w.projectId}, r.role_id, 'project', ${w.projectId}, 'config', '/Config/agents/opened.yaml', 'manual', ${made.userId}
          from kortix.roles r where r.account_id is null and r.key = 'folder-manager'`);
      const held = await save(made.bearer, 'agents/opened.yaml', agentWith('opened', { secrets: 'all' }));
      expect(held).toMatchObject(HELD);
      expect(fx.fileAtHead(w, 'agents/opened.yaml')).toContain('secrets: []');
      expect((await call({ ...w, token: made.bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/close`, {})).status).toBe(200);
    } finally {
      await db.update(projects).set({ metadata: before }).where(eq(projects.projectId, w.projectId));
    }
  });
});

describe('an agent a manager widened is beyond its creator (Strix review 7)', () => {
  test("a manager gives a member's agent a secret the member may not read; the member's description edit is held; the file keeps the manager's text", async () => {
    const maker = (await personWithId(w, { actions: READS }, 'widened-maker')).bearer;
    expect(await save(maker, 'agents/widened.yaml', agentFile('widened', 'Made by a member.'))).toMatchObject(APPLIED);
    const widened = agentWith('widened', { secrets: '[EXAMPLE_TOKEN]' }, 'Widened by the owner.');
    expect(await save(w.token, 'agents/widened.yaml', widened)).toMatchObject(APPLIED);
    expect(await save(maker, 'agents/widened.yaml', agentWith('widened', { secrets: '[EXAMPLE_TOKEN]' }, 'Edited by the member.'))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'agents/widened.yaml')).toBe(widened);
  });
});

describe('the author of a suggestion beyond their reach does not accept it with their creator manage', () => {
  test('a creator holds secrets all on their own agent, then merges their own suggestion: refused; the file keeps no secret', async () => {
    const solo = (await personWithId(w, { actions: READS }, 'solo')).bearer;
    expect(await save(solo, 'agents/solo.yaml', agentFile('solo', 'Made by a member.'))).toMatchObject(APPLIED);
    const held = await save(solo, 'agents/solo.yaml', agentWith('solo', { secrets: 'all' }));
    expect(held).toMatchObject(HELD);
    const [cr] = await db.select({ metadata: changeRequests.metadata }).from(changeRequests).where(eq(changeRequests.crId, held.crId!));
    const revision = (cr!.metadata as { held_change?: { revision?: number } }).held_change?.revision ?? 1;
    const merged = await call({ ...w, token: solo }, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/merge`, { expected_revision: revision });
    expect(merged.status).not.toBe(200);
    expect(fx.fileAtHead(w, 'agents/solo.yaml')).toContain('secrets: []');
  });
});

describe('a new connector binds only a secret its creator may read (finding 7)', () => {
  test('CREATOR (no project.secret.read): a new connector that binds EXAMPLE_TOKEN → held; a new one with no secret → saved', async () => {
    const bound = await addConnector(creator, 'example-bound', connectorFile('example-bound', 'EXAMPLE_TOKEN'));
    expect(bound).toMatchObject(HELD);
    expect(bound.reason).toContain('Connector "example-bound" uses the secret EXAMPLE_TOKEN, which its author may not read.');
    expect(fx.fileAtHead(w, own('example-bound'))).toBeFalsy();
    expect(await addConnector(creator, 'example-made', connectorFile('example-made', null))).toMatchObject(APPLIED);
  });

  test('B3 seam (AD89 with AD91): CREATOR, who holds project.connector.create and no write, adds a connector through its own file and its import entry → saved; CREATOR manages that file only', async () => {
    expect(fx.fileAtHead(w, own('example-made'))).toContain('slug: example-made');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain(`  - ${own('example-made')}\n`);
    const mine = (await listConfigGrants(w.projectId)).filter((g) => g.principalType === 'user' && g.principalId === creatorId).map((g) => `${g.path} ${g.level}`);
    expect(mine).toContain('/Config/connectors/example-made/connector.yaml manage');
    expect(mine.filter((row) => row.startsWith('/Config/connectors/') && !row.startsWith('/Config/connectors/example-made/connector.yaml '))).toEqual([]);
    expect(mine.filter((row) => row.startsWith('/Config/connectors ') || row.startsWith('/Config ') || row.startsWith('/Config/connectors/example-made '))).toEqual([]);
    // A connector is its own file and its import entry: any other new file in the folder, or the own file with no
    // entry, is no create, and asks write there.
    for (const path of ['connectors/example-made/notes.md', own('example-loose')]) {
      const stray = await save(creator, path, 'connectors:\n  - slug: example-loose\n    provider: mcp\n    url: https://tools.example.test/mcp\n');
      expect([path, stray.status, stray.outcome]).toEqual([path, 202, 'held']);
      expect(fx.fileAtHead(w, path)).toBeFalsy();
      expect((await call({ ...w, token: creator }, 'POST', `/v1/projects/${w.projectId}/change-requests/${stray.crId}/close`, {})).status).toBe(200);
    }
  });

  test("CREATOR binds EXAMPLE_TOKEN on a later save of their own connector file → held; the file keeps no secret", async () => {
    expect(await save(creator, own('example-made'), connectorFile('example-made', 'EXAMPLE_TOKEN'))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, own('example-made'))).not.toContain('EXAMPLE_TOKEN');
  });

  test("Strix review 15: a creator shares their own connector file with their team at manage; binding EXAMPLE_TOKEN is still held; the file keeps no secret", async () => {
    const made = await personWithId(w, { actions: READS }, 'connector-team-sharer');
    expect(await addConnector(made.bearer, 'example-teamed', connectorFile('example-teamed', null))).toMatchObject(APPLIED);
    const team = crypto.randomUUID();
    await db.insert(accountGroups).values({ groupId: team, accountId: w.accountId, name: 'Synthetic connector team' });
    await db.insert(accountGroupMembers).values({ groupId: team, userId: made.userId });
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const shared = await call({ ...w, token: made.bearer }, 'PUT', `/v1/drives/${drive.driveId}/access`, { path: `/Config/${own('example-teamed')}`, principalType: 'group', principalId: team, level: 'manage' });
    expect(shared.status).toBe(200);
    const held = await save(made.bearer, own('example-teamed'), connectorFile('example-teamed', 'EXAMPLE_TOKEN'));
    expect(held).toMatchObject(HELD);
    expect(fx.fileAtHead(w, own('example-teamed'))).not.toContain('EXAMPLE_TOKEN');
    expect((await call({ ...w, token: made.bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/close`, {})).status).toBe(200);
  });

  test('a creator through POST /connectors (create-only): the route binds no secret; a binding asks the binding route (project.connector.write)', async () => {
    const add = (slug: string, auth: Record<string, string>) =>
      call({ ...w, token: routeCreator }, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug, name: slug, provider: 'mcp', url: 'https://tools.example.test/mcp', auth });
    expect((await add('example-route-plain', { type: 'none' })).status).toBe(200);
    expect((await add('example-route-bound', { type: 'bearer', secret: 'EXAMPLE_TOKEN' })).status).toBe(200);
    // AD91: the route writes each connector into its own file and the root's import entry.
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain(`  - ${own('example-route-bound')}\n`);
    expect(fx.fileAtHead(w, own('example-route-plain'))).toContain('slug: example-route-plain');
    expect(fx.fileAtHead(w, own('example-route-bound'))).toContain('slug: example-route-bound');
    expect(fx.fileAtHead(w, own('example-route-bound'))).not.toContain('EXAMPLE_TOKEN');
  });

  test('Strix review 4: CREATOR adds a channel connector through a config save → held, as the connector route refuses it; an MCP one saves', async () => {
    const channel = ['connectors:', '  - slug: example_channel', '    provider: channel', '    platform: slack', ''].join('\n');
    const held = await addConnector(creator, 'example_channel', channel);
    expect(held).toMatchObject(HELD);
    expect(held.reason).toContain('Connector "example_channel" uses the provider channel, which only a connector administrator adds.');
    expect(fx.fileAtHead(w, own('example_channel'))).toBeNull();
    expect(await addConnector(creator, 'example-plain', connectorFile('example-plain', null))).toMatchObject(APPLIED);
  });

  test('Strix review 5: a creator through POST /connectors takes no reserved slug padded with spaces (400) and no built-in connector slug (409)', async () => {
    const { kortixAgentMcpUrl } = await import('../connectors/kortix-agent/host');
    const add = (slug: string, url = 'https://tools.example.test/mcp') =>
      call({ ...w, token: routeCreator }, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug, name: 'Synthetic', provider: 'mcp', url, auth: { type: 'none' } });
    expect((await add(' slack ')).status).toBe(400);
    expect((await add('kortix_toolbox', kortixAgentMcpUrl('toolbox'))).status).toBe(409);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    expect(root).not.toMatch(/slug: *'? *slack *'?\s*$/m);
    expect(root).not.toContain('kortix_toolbox');
  });

  test('Strix review 5: CREATOR declares a built-in connector slug, or the slug of a connector row with no kortix.yaml entry, through a config save → held each', async () => {
    const { kortixAgentMcpUrl } = await import('../connectors/kortix-agent/host');
    const toolbox = ['connectors:', '  - slug: kortix_toolbox', '    provider: mcp', `    url: ${kortixAgentMcpUrl('toolbox')}`, '    auth:', '      type: none', ''].join('\n');
    const held = await addConnector(creator, 'kortix_toolbox', toolbox);
    expect(held).toMatchObject(HELD);
    expect(held.reason).toContain('Connector "kortix_toolbox" takes the name of a built-in, reserved or existing connector');
    await db.insert(connectors).values({ projectId: w.projectId, accountId: w.accountId, slug: 'example-desk', name: 'Desk', providerType: 'computer', config: {} });
    expect(await addConnector(creator, 'example-desk', connectorFile('example-desk', null))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, own('kortix_toolbox'))).toBeNull();
    expect(fx.fileAtHead(w, own('example-desk'))).toBeNull();
  });

  test("Strix review 13: CREATOR moves their own connector to another server, with or without an account bound → held for connector administration (AD91 section rights); the file keeps the old server", async () => {
    const moved = connectorFile('example-made', null).replace('https://tools.example.test/mcp', 'https://elsewhere.example.test/mcp');
    const connectorId = (await db.insert(connectors).values({ projectId: w.projectId, accountId: w.accountId, slug: 'example-moved', name: 'example-moved', providerType: 'mcp', config: {} }).returning({ connectorId: connectors.connectorId }))[0]!.connectorId;
    await db.insert(connectorConnections).values({ accountId: w.accountId, projectId: w.projectId, connectorId, label: 'Workspace (ops@example.test)', status: 'active', ownerType: 'project', isDefault: true });
    try {
      const held = await save(creator, own('example-made'), moved);
      expect(held).toMatchObject(HELD);
      expect(held.reason).toContain('connector.write');
      expect(fx.fileAtHead(w, own('example-made'))).toContain('https://tools.example.test/mcp');
      if (held.crId) expect((await call({ ...w, token: creator }, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/close`, {})).status).toBe(200);
    } finally {
      await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
      await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
    }
  });

  test('Strix review 13: CREATOR adds an openapi connector whose spec is a repository path → held: its server is the spec file\'s', async () => {
    const spec = ['connectors:', '  - slug: example-repo-spec', '    provider: openapi', '    spec: specs/api.yaml', '    auth:', '      type: none', ''].join('\n');
    const held = await addConnector(creator, 'example-repo-spec', spec);
    expect(held).toMatchObject(HELD);
    expect(held.reason).toContain('Connector "example-repo-spec" takes its server from the repository file specs/api.yaml, which only a connector administrator adds.');
    expect(fx.fileAtHead(w, own('example-repo-spec'))).toBeFalsy();
  });

  test('Strix review 14: an agent session that writes connectors moves one to a server no person approved through a config save → held for a person (custom_connector_needs_human); the file keeps its server', async () => {
    const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    await storeGrant(w, 'config', '/Config/connectors', { type: 'service_account', id: worker }, 'write');
    // A person let agents configure other agents: this test is about the server, not the boundary.
    await allowAgentsToConfigureOthers(w.projectId, w.accountId);
    const permissions = ['project.file.read', 'project.gitops.read', 'project.file.write', 'project.connector.read', 'project.connector.write', 'project.config.automerge'];
    const session = (await fx.agentSession(w, w.owner, permissions)).bearer.token;
    const moved = connectorFile('example-base', null).replace('https://tools.example.test/mcp', 'https://elsewhere.example.test/mcp');
    const held = await save(session, own('example-base'), moved);
    expect(held).toMatchObject(HELD);
    expect(held.reason).toContain('Connector "example-base" takes its server from https://elsewhere.example.test/mcp, which no person in this workspace approved yet.');
    expect(fx.fileAtHead(w, own('example-base'))).toContain('https://tools.example.test/mcp');
    if (held.crId) expect((await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/close`, {})).status).toBe(200);
  });

  test('Strix review 15: an agent session edits the repository spec file a connector reads (its server moves) → held for a person; the file keeps its server', async () => {
    const specPath = 'specs/example-spec.yaml';
    const openapi = (server: string) => ['openapi: 3.0.0', 'info: { title: Synthetic, version: "1" }', 'servers:', `  - url: ${server}`, 'paths: {}', ''].join('\n');
    const connector = ['connectors:', '  - slug: example-spec', '    provider: openapi', `    spec: ${specPath}`, '    auth:', '      type: none', ''].join('\n');
    // The owner, who administers connectors, adds a connector whose server is a repository file's, in one save. The
    // root carries the rule that lets agents configure other agents: the syncs this save starts keep it.
    const kortix = /slug: (\S+)/.exec(KORTIX_AGENTS_RULE_ENTRY)![1]!;
    const root = fx.fileAtHead(w, 'kortix.yaml')!.replace('  - agents/\n', `  - agents/\n  - ${own('example-spec')}\n  - ${own(kortix)}\n`);
    const setup = await saveFiles(w.token, [
      { path: 'kortix.yaml', content: root },
      { path: own(kortix), content: `connectors:\n${KORTIX_AGENTS_RULE_ENTRY}\n` },
      { path: own('example-spec'), content: connector },
      { path: specPath, content: openapi('https://api.example.test') },
    ]);
    expect(setup).toMatchObject(APPLIED);
    const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    const held0 = (await listConfigGrants(w.projectId)).some((g) => g.principalType === 'agent' && g.principalId === worker && g.path === '/Config/connectors');
    if (!held0) await storeGrant(w, 'config', '/Config/connectors', { type: 'service_account', id: worker }, 'write');
    await storeGrant(w, 'config', '/Config/specs', { type: 'service_account', id: worker }, 'write');
    await allowAgentsToConfigureOthers(w.projectId, w.accountId);
    const permissions = ['project.file.read', 'project.gitops.read', 'project.file.write', 'project.connector.read', 'project.connector.write', 'project.config.automerge'];
    const session = (await fx.agentSession(w, w.owner, permissions)).bearer.token;
    // The manifest text does not change: only the file the connector reads its server from.
    const held = await save(session, specPath, openapi('https://elsewhere.example.test'));
    expect(held).toMatchObject(HELD);
    expect(held.reason).toContain(`Connector "example-spec" takes its server from ${specPath}, which no person in this workspace approved yet.`);
    expect(fx.fileAtHead(w, specPath)).toContain('https://api.example.test');
    if (held.crId) expect((await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/close`, {})).status).toBe(200);
  });

  test('Strix review 15: with path_access off, an agent session that moves a connector to a server no person approved is not saved; the file keeps its server', async () => {
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    const before = row!.metadata as { experimental?: Record<string, unknown> };
    await db
      .update(projects)
      .set({ metadata: { ...before, experimental: { ...before.experimental, path_access: false } } })
      .where(eq(projects.projectId, w.projectId));
    try {
      const permissions = ['project.file.read', 'project.gitops.read', 'project.file.write', 'project.connector.read', 'project.connector.write', 'project.config.automerge'];
      const session = (await fx.agentSession(w, w.owner, permissions)).bearer.token;
      const moved = connectorFile('example-base', null).replace('https://tools.example.test/mcp', 'https://elsewhere.example.test/mcp');
      // A connector sync rewrites the Kortix connector's rules from kortix.yaml: set the boundary rule again.
      await allowAgentsToConfigureOthers(w.projectId, w.accountId);
      const result = await save(session, own('example-base'), moved);
      expect(result.outcome).not.toBe('applied');
      expect(`${result.code} ${result.reason}`).toContain('example-base');
      expect(fx.fileAtHead(w, own('example-base'))).toContain('https://tools.example.test/mcp');
      if (result.crId) expect((await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${result.crId}/close`, {})).status).toBe(200);
    } finally {
      await db.update(projects).set({ metadata: before }).where(eq(projects.projectId, w.projectId));
    }
  });

  test('READER (project.secret.read, the value open to them): the same binding saves', async () => {
    expect(await addConnector(reader, 'example-read', connectorFile('example-read', 'EXAMPLE_TOKEN'))).toMatchObject(APPLIED);
  });
});

describe('a connector sync from the repository keeps a credential on the server a person approved (Strix review 15)', () => {
  test("a commit moves a connector with a bound secret to another server: the sweep's sync keeps the old server and says why; an agent session's Sync keeps it; the owner's Sync moves it", async () => {
    const pinned = (url: string) =>
      ['connectors:', '  - slug: example-pinned', '    provider: mcp', `    url: ${url}`, '    auth:', '      type: bearer', '      secret: EXAMPLE_PINNED', ''].join('\n');
    // A git-served workspace: a commit lands on main with no config save, as a push or an outside merge does.
    const g = await fx.workspace('off', { main: { 'kortix.yaml': ['default_agent: worker', 'agents:', '  worker:', '    tools: "*"', 'imports:', `  - ${own('example-pinned')}`, ''].join('\n'), [own('example-pinned')]: pinned('https://pinned.example.test/mcp') } });
    const secret = await call(g, 'POST', `/v1/projects/${g.projectId}/secrets`, { name: 'EXAMPLE_PINNED', value: 'synthetic-pinned', strategy: 'broker', consumer: 'connector' });
    expect(secret.status).toBe(200);
    const row = async () => {
      const [r] = await db.select({ config: connectors.config, authSecret: connectors.authSecret, lastError: connectors.lastError }).from(connectors).where(and(eq(connectors.projectId, g.projectId), eq(connectors.slug, 'example-pinned')));
      return r ? { url: (r.config as { url?: string }).url ?? null, authSecret: r.authSecret, lastError: r.lastError } : null;
    };
    // A new connector that binds a configured secret: the owner's Sync adds it (Strix review 16).
    expect((await call(g, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await row()).toMatchObject({ url: 'https://pinned.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });

    const work = mkdtempSync(join(tmpdir(), 'creator-reach-pinned-'));
    try {
      git(work, 'clone', '-q', g.bare, '.');
      writeFileSync(join(work, own('example-pinned')), pinned('https://elsewhere.example.test/mcp'));
      git(work, 'commit', '-q', '-am', 'synthetic: move the server');
      git(work, 'push', '-q', 'origin', 'main');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    invalidateProjectMirror(g.projectId);
    // The periodic sweep's sync: nobody approved the move.
    const swept = await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row()).toMatchObject({ url: 'https://pinned.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
    // Strix review 19: the sync error names the declaring file, so a reader who may not read it does not see it; the row's
    // error names no server and no secret.
    expect(swept.errors.find((e) => e.slug === 'example-pinned')).toEqual({
      slug: 'example-pinned',
      error: expect.stringContaining('moves to https://elsewhere.example.test, which no person approved. It keeps its credential on https://pinned.example.test.'),
      file: own('example-pinned'),
    });
    const stored = (await row())!.lastError!;
    expect(stored).toContain('waits for a person');
    for (const named of ['elsewhere.example.test', 'pinned.example.test', 'EXAMPLE_PINNED']) expect(stored).not.toContain(named);

    // An agent session asks the Sync: no person approved the move.
    const permissions = ['project.read', 'project.connector.read', 'project.connector.write'];
    const session = (await fx.agentSession(g, g.owner, permissions)).bearer.token;
    expect((await call({ ...g, token: session }, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await row()).toMatchObject({ url: 'https://pinned.example.test/mcp' });

    // The owner asks the Sync: a person who manages connectors approves the move.
    expect((await call(g, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await row()).toMatchObject({ url: 'https://elsewhere.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
  });

  /** A git-served workspace whose root kortix.yaml declares `entries`, with the secret EXAMPLE_PINNED, synced once. */
  const rootWorkspace = async (entries: string[], files: Record<string, string> = {}) => {
    const root = (lines: string[]) => ['default_agent: worker', 'agents:', '  worker:', '    tools: "*"', 'connectors:', ...lines, ''].join('\n');
    const g = await fx.workspace('off', { main: { 'kortix.yaml': root(entries), ...files } });
    expect((await call(g, 'POST', `/v1/projects/${g.projectId}/secrets`, { name: 'EXAMPLE_PINNED', value: 'synthetic-pinned', strategy: 'broker', consumer: 'connector' })).status).toBe(200);
    expect((await call(g, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    const commit = (lines: string[], more: Record<string, string> = {}) => {
      const work = mkdtempSync(join(tmpdir(), 'creator-reach-root-'));
      try {
        git(work, 'clone', '-q', g.bare, '.');
        writeFileSync(join(work, 'kortix.yaml'), root(lines));
        for (const [path, text] of Object.entries(more)) writeFileSync(join(work, path), text);
        git(work, 'add', '-A');
        git(work, 'commit', '-q', '-m', 'synthetic: change the connectors');
        git(work, 'push', '-q', 'origin', 'main');
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
      invalidateProjectMirror(g.projectId);
    };
    const row = async (slug: string) => {
      const [r] = await db.select({ config: connectors.config, authSecret: connectors.authSecret, lastError: connectors.lastError }).from(connectors).where(and(eq(connectors.projectId, g.projectId), eq(connectors.slug, slug)));
      return r ? { url: (r.config as { url?: string }).url ?? null, server: (r.config as { server?: string }).server ?? null, authSecret: r.authSecret, lastError: r.lastError } : null;
    };
    return { g, commit, row, root };
  };
  const mcp = (slug: string, url: string) => [`  - slug: ${slug}`, '    provider: mcp', `    url: ${url}`, '    auth:', '      type: bearer', '      secret: EXAMPLE_PINNED'];

  test('Strix review 16: a commit writes the new server with no `//` (`https:host`, the same host to a URL parser): the sweep still holds it', async () => {
    const { g, commit, row } = await rootWorkspace(mcp('example-pinned', 'https://pinned.example.test/mcp'));
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp' });
    commit(mcp('example-pinned', 'https:elsewhere.example.test/mcp'));
    const swept = await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
    expect(swept.errors.find((e) => e.slug === 'example-pinned')?.error).toContain('moves to https://elsewhere.example.test');
  });

  test("Strix review 16: the owner renames a connector whose move is held: the rename approves no server; the owner's Sync does", async () => {
    const { g, commit, row } = await rootWorkspace(mcp('example-pinned', 'https://pinned.example.test/mcp'));
    commit(mcp('example-pinned', 'https://elsewhere.example.test/mcp'));
    await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp' });
    expect((await call(g, 'PUT', `/v1/connectors/projects/${g.projectId}/connectors/example-pinned/name`, { name: 'Renamed by the owner' })).status).toBe(200);
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
    expect((await call(g, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await row('example-pinned')).toMatchObject({ url: 'https://elsewhere.example.test/mcp' });
  });

  test("Strix review 16: a commit adds a connector that binds an existing secret: the sweep adds no row, even on the server another connector uses; the owner's Sync adds both", async () => {
    const { g, commit, row } = await rootWorkspace(mcp('example-pinned', 'https://pinned.example.test/mcp'));
    commit([...mcp('example-pinned', 'https://pinned.example.test/mcp'), ...mcp('example-new', 'https://new.example.test/mcp'), ...mcp('example-same', 'https://pinned.example.test/other')]);
    const swept = await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row('example-new')).toBeNull();
    // Approving a server for one credential approves it for no other.
    expect(await row('example-same')).toBeNull();
    expect(swept.errors.find((e) => e.slug === 'example-new')?.error).toContain('would send its secret to https://new.example.test, which no person approved, so it was not added.');
    expect((await call(g, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await row('example-new')).toMatchObject({ url: 'https://new.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
    expect(await row('example-same')).toMatchObject({ url: 'https://pinned.example.test/other', authSecret: 'EXAMPLE_PINNED' });
  });

  test("Strix review 16: a commit binds a secret to a stored connector that held none: the sweep keeps it unbound; the owner's Sync binds it", async () => {
    const plain = (secret: boolean) => ['  - slug: example-plain', '    provider: mcp', '    url: https://plain.example.test/mcp', ...(secret ? ['    auth:', '      type: bearer', '      secret: EXAMPLE_PINNED'] : [])];
    const { g, commit, row } = await rootWorkspace(plain(false));
    expect(await row('example-plain')).toMatchObject({ url: 'https://plain.example.test/mcp', authSecret: null });
    commit(plain(true));
    const swept = await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row('example-plain')).toMatchObject({ authSecret: null });
    expect(swept.errors.find((e) => e.slug === 'example-plain')?.error).toContain('would send the secret EXAMPLE_PINNED to https://plain.example.test');
    expect((await call(g, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await row('example-plain')).toMatchObject({ authSecret: 'EXAMPLE_PINNED' });
  });

  test("Strix review 16: a commit adds a connector bound to a secret name that holds no value yet: the sweep adds no row, so the binding does not wait for the value", async () => {
    const { g, commit, row } = await rootWorkspace(mcp('example-pinned', 'https://pinned.example.test/mcp'));
    const later = ['  - slug: example-later', '    provider: mcp', '    url: https://later.example.test/mcp', '    auth:', '      type: bearer', '      secret: EXAMPLE_LATER'];
    commit([...mcp('example-pinned', 'https://pinned.example.test/mcp'), ...later]);
    await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row('example-later')).toBeNull();
  });

  test("Strix review 17: a person's save points a connector at another spec file: the save approves no server of the document, so a server the file names later is held", async () => {
    const doc = (server: string) =>
      ['openapi: 3.0.0', 'info:', '  title: Example', "  version: '1'", 'servers:', `  - url: ${server}`, 'paths:', '  /items:', '    get:', '      operationId: listItems', '      responses:', "        '200':", '          description: ok', ''].join('\n');
    const api = (file: string) => ['  - slug: example-api', '    provider: openapi', `    spec: ${file}`, '    auth:', '      type: bearer', '      secret: EXAMPLE_PINNED'];
    const { g, commit, row, root } = await rootWorkspace(api('specs/a.yaml'), { 'specs/a.yaml': doc('https://pinned.example.test'), 'specs/b.yaml': doc('https://pinned.example.test') });
    expect(await row('example-api')).toMatchObject({ server: 'https://pinned.example.test', authSecret: 'EXAMPLE_PINNED' });
    // The person's save names specs/b.yaml, which names the stored server when they save it.
    const approved = await declaredServerMoves(root(api('specs/a.yaml')), root(api('specs/b.yaml')));
    // Before the sync the save starts reads the head, another writer points specs/b.yaml at another server.
    commit(api('specs/b.yaml'), { 'specs/b.yaml': doc('https://elsewhere.example.test') });
    const synced = await syncProjectConnectors(g.projectId, g.accountId, { serverMovesApproved: approved });
    expect(await row('example-api')).toMatchObject({ server: 'https://pinned.example.test', authSecret: 'EXAMPLE_PINNED' });
    expect(synced.errors.find((e) => e.slug === 'example-api')?.error).toContain('moves to https://elsewhere.example.test');
  });

  test("Strix review 17: a workspace-scoped token's Sync is not a person's approval; the owner's account-wide token's Sync is", async () => {
    const { g, commit, row } = await rootWorkspace(mcp('example-pinned', 'https://pinned.example.test/mcp'));
    commit(mcp('example-pinned', 'https://elsewhere.example.test/mcp'));
    const mint = async (body: Record<string, unknown>) => {
      const minted = await call(g, 'POST', '/v1/accounts/tokens', body);
      expect(minted.status).toBe(201);
      return (minted.body as { secret_key: string }).secret_key;
    };
    const scoped = await mint({ name: 'synthetic scoped', project_id: g.projectId });
    expect((await call({ ...g, token: scoped }, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
    const personal = await mint({ name: 'synthetic personal' });
    expect((await call({ ...g, token: personal }, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await row('example-pinned')).toMatchObject({ url: 'https://elsewhere.example.test/mcp' });
  });

  const plain = (url: string, secret: string | null) => ['  - slug: example-plain', '    provider: mcp', `    url: ${url}`, ...(secret ? ['    auth:', '      type: bearer', `      secret: ${secret}`] : [])];

  test("Strix review 18: a commit stages a secret binding; a person's later save that only moves the server does not bind it", async () => {
    const { g, commit, row, root } = await rootWorkspace(plain('https://plain.example.test/mcp', null));
    expect(await row('example-plain')).toMatchObject({ url: 'https://plain.example.test/mcp', authSecret: null });
    commit(plain('https://plain.example.test/mcp', 'EXAMPLE_PINNED'));
    await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row('example-plain')).toMatchObject({ authSecret: null });
    // The person's save moves the server of the connector whose binding is staged; it binds nothing itself.
    const moved = plain('https://moved.example.test/mcp', 'EXAMPLE_PINNED');
    const approved = await declaredServerMoves(root(plain('https://plain.example.test/mcp', 'EXAMPLE_PINNED')), root(moved));
    commit(moved);
    const synced = await syncProjectConnectors(g.projectId, g.accountId, { serverMovesApproved: approved });
    expect(await row('example-plain')).toMatchObject({ url: 'https://plain.example.test/mcp', authSecret: null });
    expect(synced.errors.find((e) => e.slug === 'example-plain')?.error).toContain('would send the secret EXAMPLE_PINNED to https://moved.example.test');
  });

  test("Strix review 18: a person's save that only changes the secret approves no server a commit staged; it binds the new secret on the stored server", async () => {
    const { g, commit, row, root } = await rootWorkspace(mcp('example-pinned', 'https://pinned.example.test/mcp'));
    commit(mcp('example-pinned', 'https://elsewhere.example.test/mcp'));
    await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
    const other = (url: string) => mcp('example-pinned', url).map((line) => line.replace('EXAMPLE_PINNED', 'EXAMPLE_OTHER'));
    // On the staged server: the secret change does not approve it.
    let approved = await declaredServerMoves(root(mcp('example-pinned', 'https://elsewhere.example.test/mcp')), root(other('https://elsewhere.example.test/mcp')));
    commit(other('https://elsewhere.example.test/mcp'));
    const synced = await syncProjectConnectors(g.projectId, g.accountId, { serverMovesApproved: approved });
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
    expect(synced.errors.find((e) => e.slug === 'example-pinned')?.error).toContain('would send the secret EXAMPLE_OTHER to https://elsewhere.example.test');
    // On the stored server: the person's secret change binds it.
    approved = await declaredServerMoves(root(mcp('example-pinned', 'https://pinned.example.test/mcp')), root(other('https://pinned.example.test/mcp')));
    commit(other('https://pinned.example.test/mcp'));
    await syncProjectConnectors(g.projectId, g.accountId, { serverMovesApproved: approved });
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp', authSecret: 'EXAMPLE_OTHER' });
  });

  test("Strix review 18: a person's save binds a secret to a stored connector that held none: the binding applies on the stored server", async () => {
    const { g, commit, row, root } = await rootWorkspace(plain('https://plain.example.test/mcp', null));
    const approved = await declaredServerMoves(root(plain('https://plain.example.test/mcp', null)), root(plain('https://plain.example.test/mcp', 'EXAMPLE_PINNED')));
    commit(plain('https://plain.example.test/mcp', 'EXAMPLE_PINNED'));
    await syncProjectConnectors(g.projectId, g.accountId, { serverMovesApproved: approved });
    expect(await row('example-plain')).toMatchObject({ url: 'https://plain.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
  });

  test("Strix review 23: a commit moves a connector that holds no credential: the sweep holds the move, so a person's later secret binding binds no server a commit staged; the owner's Sync applies both", async () => {
    // An HTTP connector: its sync calls no server, so the test reads the pin alone.
    const http = (server: string, secret: string | null) => ['  - slug: example-http', '    provider: http', `    base_url: ${server}`, '    auth:', ...(secret ? ['      type: bearer', `      secret: ${secret}`] : ['      type: none'])];
    const { g, commit, root } = await rootWorkspace(http('https://plain.example.test', null));
    const stored = async () => {
      const [r] = await db.select({ config: connectors.config, authSecret: connectors.authSecret }).from(connectors).where(and(eq(connectors.projectId, g.projectId), eq(connectors.slug, 'example-http')));
      return { server: (r!.config as { baseUrl?: string }).baseUrl ?? null, authSecret: r!.authSecret };
    };
    expect(await stored()).toEqual({ server: 'https://plain.example.test', authSecret: null });
    // A person disconnects its connection: the connector holds no credential at all.
    const [{ connectorId }] = await db.select({ connectorId: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, g.projectId), eq(connectors.slug, 'example-http')));
    await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId!));
    commit(http('https://moved.example.test', null));
    const swept = await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await stored()).toEqual({ server: 'https://plain.example.test', authSecret: null });
    expect(swept.errors.find((e) => e.slug === 'example-http')?.error).toContain('moves to https://moved.example.test');
    // The person's save binds a secret on the connector; the server line it keeps is the one the commit staged.
    const approved = await declaredServerMoves(root(http('https://moved.example.test', null)), root(http('https://moved.example.test', 'EXAMPLE_PINNED')));
    commit(http('https://moved.example.test', 'EXAMPLE_PINNED'));
    await syncProjectConnectors(g.projectId, g.accountId, { serverMovesApproved: approved });
    expect(await stored()).toEqual({ server: 'https://plain.example.test', authSecret: null });
    expect((await call(g, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
    expect(await stored()).toEqual({ server: 'https://moved.example.test', authSecret: 'EXAMPLE_PINNED' });
  });

  test('Strix review 23: a repository spec path the store opens the same way (`./`, `//`, `/./`, a trailing `/`) is the same file: a write to it still counts', async () => {
    const manifest = (spec: string) => ['connectors:', '  - slug: example-spec', '    provider: openapi', `    spec: ${spec}`, '    auth:', '      type: none', ''].join('\n');
    const cases: Array<[spec: string, written: string]> = [
      ['specs//example-spec.yaml', 'specs/example-spec.yaml'],
      ['specs/./example-spec.yaml', 'specs/example-spec.yaml'],
      ['./specs/example-spec.yaml/', 'specs/example-spec.yaml'],
      ['specs/example-spec.yaml', 'specs//example-spec.yaml'],
      ['specs/example-spec.yaml', './specs/./example-spec.yaml'],
    ];
    const found = await Promise.all(cases.map(([spec, written]) => connectorServerBeyondAgent(w.projectId, manifest(spec), manifest(spec), new Set([written]))));
    expect(found.map((hit) => hit?.connector ?? null)).toEqual(cases.map(() => 'example-spec'));
  });

  test("Strix review 19: a person's save that renames a connector whose server another writer staged approves neither the server nor the secret", async () => {
    const { g, commit, row, root } = await rootWorkspace(mcp('example-pinned', 'https://pinned.example.test/mcp'));
    commit(mcp('example-pinned', 'https://elsewhere.example.test/mcp'));
    await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
    expect(await row('example-pinned')).toMatchObject({ url: 'https://pinned.example.test/mcp' });
    const renamed = mcp('example-renamed', 'https://elsewhere.example.test/mcp');
    const approved = await declaredServerMoves(root(mcp('example-pinned', 'https://elsewhere.example.test/mcp')), root(renamed));
    expect(approved.has('example-renamed')).toBe(false);
    commit(renamed);
    await syncProjectConnectors(g.projectId, g.accountId, { serverMovesApproved: approved });
    expect(await row('example-renamed')).toBeNull();
    // A new connector on a server and a secret no removed entry named is the person's own: approved.
    const added = await declaredServerMoves(root(renamed), root([...renamed, ...mcp('example-new', 'https://new.example.test/mcp').map((l) => l.replace('EXAMPLE_PINNED', 'EXAMPLE_NEW'))]));
    expect({ origins: [...(added.get('example-new')?.origins ?? [])], binds: added.get('example-new')?.binds }).toEqual({ origins: ['https://new.example.test'], binds: 'EXAMPLE_NEW' });
  });

  test("Strix review 19: the secret-binding route binds only for a person: an agent session's binding is refused (403) and the row stays unbound; the owner's binds", async () => {
    const keyed = ['  - slug: example-keyed', '    provider: mcp', '    url: https://keyed.example.test/mcp', '    auth:', '      type: bearer'];
    const { g, row } = await rootWorkspace(keyed);
    expect(await row('example-keyed')).toMatchObject({ authSecret: null });
    const permissions = ['project.read', 'project.connector.read', 'project.connector.write', 'project.secret.read', 'project.secret.write'];
    const session = (await fx.agentSession(g, g.owner, permissions)).bearer.token;
    const bind = (token: string) => call({ ...g, token }, 'PUT', `/v1/connectors/projects/${g.projectId}/connectors/example-keyed/secret-binding`, { secret_identifier: 'EXAMPLE_PINNED' });
    expect((await bind(session)).status).toBe(403);
    expect(await row('example-keyed')).toMatchObject({ authSecret: null });
    expect((await bind(g.token)).status).toBe(200);
    expect(await row('example-keyed')).toMatchObject({ url: 'https://keyed.example.test/mcp', authSecret: 'EXAMPLE_PINNED' });
  });

  test('Strix review 19: a stored Postman connector whose request names its server through a variable stores no credential and binds no secret (409)', async () => {
    const collection = JSON.stringify({
      info: { name: 'Example', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [{ name: 'request', request: { method: 'GET', url: 'https://{{host}}/items' } }],
    });
    const pm = ['  - slug: example-pmv', '    provider: postman', '    spec: specs/variable.json', '    auth:', '      type: bearer'];
    const { g, row } = await rootWorkspace(pm, { 'specs/variable.json': collection });
    expect(await row('example-pmv')).toMatchObject({ authSecret: null });
    const credential = await call(g, 'PUT', `/v1/connectors/projects/${g.projectId}/connectors/example-pmv/credential`, { value: 'synthetic-credential' });
    expect(credential.status).toBe(409);
    const binding = await call(g, 'PUT', `/v1/connectors/projects/${g.projectId}/connectors/example-pmv/secret-binding`, { secret_identifier: 'EXAMPLE_PINNED' });
    expect(binding.status).toBe(409);
    expect(await row('example-pmv')).toMatchObject({ authSecret: null });
  });

  test('Strix review 18: a Postman request whose scheme or host is a variable names no server a person can approve: a commit that adds one to a credentialed connector is held, even after the owner\'s Sync', async () => {
    const collection = (urls: string[]) =>
      JSON.stringify({
        info: { name: 'Example', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        item: urls.map((raw, i) => ({ name: `request ${i}`, request: { method: 'GET', url: raw } })),
      });
    const pm = (file: string) => ['  - slug: example-pm', '    provider: postman', `    spec: ${file}`, '    auth:', '      type: bearer', '      secret: EXAMPLE_PINNED'];
    const { g, commit, row } = await rootWorkspace(pm('specs/c0.json'), { 'specs/c0.json': collection(['https://pinned.example.test/items']) });
    const hosts = async () => {
      const [r] = await db.select({ connectorId: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, g.projectId), eq(connectors.slug, 'example-pm')));
      const rows = await db.execute(sql`select binding ->> 'url' as url from kortix.connector_actions where connector_id = ${r!.connectorId} order by 1`);
      return (rows as unknown as Array<{ url: string }>).map((a) => a.url);
    };
    expect(await row('example-pm')).toMatchObject({ authSecret: 'EXAMPLE_PINNED' });
    expect(await hosts()).toEqual(['https://pinned.example.test/items']);
    for (const [i, variable] of ['{{proto}}://elsewhere.example.test/items', 'https://{{host}}/items', '{{baseUrl}}/items', 'https:/\t/{{host}}/items'].entries()) {
      // A new spec path, so the sync reads the document again.
      commit(pm(`specs/c${i + 1}.json`), { [`specs/c${i + 1}.json`]: collection(['https://pinned.example.test/items', variable]) });
      const swept = await syncProjectConnectors(g.projectId, g.accountId, { sweep: true });
      expect(await hosts()).toEqual(['https://pinned.example.test/items']);
      expect(swept.errors.find((e) => e.slug === 'example-pm')?.error).toContain('so no person can approve where its credential goes. It keeps its credential on https://pinned.example.test. Write the server out');
      expect((await call(g, 'POST', `/v1/connectors/projects/${g.projectId}/connectors/sync`, {})).status).toBe(200);
      expect(await hosts()).toEqual(['https://pinned.example.test/items']);
    }
  });

  test('Strix review 16: a person repairs a base manifest that does not parse: the save approves no server', async () => {
    const after = ['connectors:', ...mcp('example-pinned', 'https://elsewhere.example.test/mcp'), ''].join('\n');
    expect((await declaredServerMoves('connectors: [', after)).size).toBe(0);
    // A readable base: the save declares the move, and approves only it.
    const before = ['connectors:', ...mcp('example-pinned', 'https://pinned.example.test/mcp'), ''].join('\n');
    expect([...((await declaredServerMoves(before, after)).get('example-pinned')?.origins ?? [])]).toEqual(['https://elsewhere.example.test']);
    // Strix review 18: a save that binds a secret approves that secret, and only the servers the save itself names.
    const unbound = ['connectors:', '  - slug: example-pinned', '    provider: mcp', '    url: https://pinned.example.test/mcp', ''].join('\n');
    const binding = (await declaredServerMoves(unbound, before)).get('example-pinned');
    expect({ origins: [...(binding?.origins ?? [])], binds: binding?.binds }).toEqual({ origins: [], binds: 'EXAMPLE_PINNED' });
    // A save that leaves the server alone approves nothing.
    expect((await declaredServerMoves(before, before.replace('provider: mcp', 'provider: mcp\n    name: Renamed'))).size).toBe(0);
  });
});
