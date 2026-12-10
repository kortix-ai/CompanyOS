/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the write decision with `path_access`
 * on (Drive-style Access Plan PR4: A3.1, A3.2, A7.1, A2.4).
 *
 * A workspace already split (each agent in `agents/<name>.yaml`, the root
 * imports `agents/`), served from its config volume, `change_request_automerge`
 * and `path_access` on. Every change goes through
 * `POST /v1/projects/:id/config/changes` on the head it read. The level of
 * the writer on each changed path decides between a save (200) and a
 * suggestion (202, held whole, by the person or the session); a merge of a
 * suggestion needs write on every held path, by a person.
 *
 * Agents: `worker` (the sessions' agent: `project.agent.write`,
 * `project.file.write`), `alpha` (the edited agent), `narrow` (grants less
 * than `worker`), `wide` (a secret `worker` lacks), `gated` (grants less, but
 * holds a config grant of write on `/Skills`, which `worker` only reads).
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { agentFile, allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { and, eq } = await import('drizzle-orm');
const { changeRequests, iamPolicies, iamRoleActions, iamRoles, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createServiceAccount, ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { insertIntoView } = await import('./helpers/compat-views');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('path-access-write-decision');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-path-write-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-write-decision');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const AGENT = 'project.agent.write';
const SKILL = 'project.skill.write';
const FILE = 'project.file.write';
const AUTOMERGE = 'project.config.automerge';
const READS = ['project.read', 'project.file.read'];
/** What every agent session reads with: the route asks `project.file.read`, the repository `project.gitops.read`. */
const AGENT_READS = ['project.file.read', 'project.gitops.read'];

const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, 'project:', '  name: Synthetic', ''].join('\n');
const SKILL_MD = '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n';

const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.').replace('kortix_permissions: []', `kortix_permissions: [${AGENT}, ${FILE}]`),
  'agents/alpha.yaml': agentFile('alpha', 'Before.'),
  'agents/narrow.yaml': agentFile('narrow', 'Grants less.'),
  'agents/wide.yaml': agentFile('wide', 'A secret worker lacks.').replace('secrets: []', 'secrets: [WIDE_KEY]'),
  'agents/gated.yaml': agentFile('gated', 'Writes skills by a grant.'),
  'skills/triage/SKILL.md': SKILL_MD,
};

/** A workspace with `CONFIG` on git and on its volume, automerge and `path_access` on. */
async function workspace(): Promise<Workspace> {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: true } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

/** `POST /config/changes` as `token`, on the head. */
async function change(w: Workspace, token: string, files: Array<{ path: string; content: string }>, removes: string[] = []) {
  return call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: a change', files, removes });
}

/** The held change request a 202 names. */
async function heldRequest(w: Workspace, body: Record<string, unknown>) {
  const crId = (body.change_request as { cr_id: string }).cr_id;
  const [cr] = await db.select().from(changeRequests).where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.crId, crId)));
  return cr!;
}

const edit = (name: string, description: string) => ({ path: `agents/${name}.yaml`, content: agentFile(name, description) });
/** An edit of `wide`'s description that keeps its secret: no permission line changes. */
const editWide = (description: string) => ({ path: 'agents/wide.yaml', content: agentFile('wide', description).replace('secrets: []', 'secrets: [WIDE_KEY]') });

describe('path_access on: the level decides between a save and a suggestion (A3.1)', () => {
  test('a person who reads: 202, their suggestion (keyed by the person, no session), never 403; a second change joins it', async () => {
    const w = await workspace();
    const head = fx.headOf(w);
    const viewer = await personWithId(w, { actions: READS }, 'reader');
    const first = await change(w, viewer.bearer, [edit('alpha', 'Suggested.')]);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: 'held', reason: { code: 'config_level_insufficient' } });
    expect(String((first.body.reason as { text: string }).text)).toContain('needs write on /Agents/alpha.yaml; the writer has read');
    const cr = await heldRequest(w, first.body);
    expect([cr.headRef, cr.originSessionId, cr.createdBy, cr.status]).toEqual(['held:person', null, viewer.userId, 'open']);
    // The author reads their own suggestion.
    const read = await call({ ...w, token: viewer.bearer }, 'GET', `/v1/projects/${w.projectId}/change-requests/${cr.crId}`);
    expect(read.status).toBe(200);
    expect(fx.headOf(w)).toBe(head);
    // One open suggestion per person per workspace: the next change joins it.
    const second = await change(w, viewer.bearer, [{ path: 'workflows/reader.md', content: '# reader\n' }]);
    expect(second.status).toBe(202);
    expect((second.body.change_request as { cr_id: string }).cr_id).toBe(cr.crId);
    expect((await fx.heldFiles(cr.crId)).map((f) => f.path)).toEqual(['agents/alpha.yaml', 'workflows/reader.md']);
    // Another person's change of the same file is their own suggestion.
    const other = await personWithId(w, { actions: READS }, 'reader2');
    const theirs = await change(w, other.bearer, [edit('alpha', 'Another suggestion.')]);
    expect(theirs.status).toBe(202);
    const theirCr = await heldRequest(w, theirs.body);
    expect([theirCr.crId === cr.crId, theirCr.createdBy]).toEqual([false, other.userId]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('a person who writes: 200; a config grant of write raises a person who reads', async () => {
    const w = await workspace();
    const writer = await personWithId(w, { actions: [...READS, AGENT] }, 'writer');
    const saved = await change(w, writer.bearer, [edit('alpha', 'Saved by a writer.')]);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('Saved by a writer.');
    const granted = await personWithId(w, { actions: READS }, 'granted');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: granted.userId }, 'write');
    const byGrant = await change(w, granted.bearer, [edit('alpha', 'Saved by a grant.')]);
    expect([byGrant.status, byGrant.body.status]).toEqual([200, 'applied']);
  });

  test('an agent at write (its action, automerge): 200; without the action it reads: 202 on its session', async () => {
    const w = await workspace();
    const writes = await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, AUTOMERGE]);
    const saved = await change(w, writes.bearer.token, [edit('alpha', 'Saved by an agent.')]);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    const reads = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE, AUTOMERGE]);
    const held = await change(w, reads.bearer.token, [edit('alpha', 'Suggested by an agent.')]);
    expect(held.status).toBe(202);
    expect(held.body).toMatchObject({ reason: { code: 'config_level_insufficient' } });
    expect((await heldRequest(w, held.body)).headRef).toBe(`held:${reads.sessionId}`);
  });

  test('mixed paths: one below write holds the whole change (AD8); nothing is saved', async () => {
    const w = await workspace();
    const head = fx.headOf(w);
    const filesOnly = await personWithId(w, { actions: [...READS, FILE] }, 'files');
    const mixed = await change(w, filesOnly.bearer, [{ path: 'workflows/files.md', content: '# files\n' }, edit('alpha', 'Mixed.')]);
    expect(mixed.status).toBe(202);
    expect(String((mixed.body.reason as { text: string }).text)).toContain('/Agents/alpha.yaml');
    expect(fx.headOf(w)).toBe(head);
    expect((await fx.heldFiles((await heldRequest(w, mixed.body)).crId)).map((f) => f.path)).toEqual(['agents/alpha.yaml', 'workflows/files.md']);
  });

  test('AD26: My Kortix acts as its person capped at read: always a suggestion, even for the owner', async () => {
    const w = await workspace();
    const { sessionId, bearer } = await fx.myKortixSession(w, w.owner);
    const held = await change(w, bearer.token, [edit('alpha', 'By My Kortix.')]);
    expect(held.status).toBe(202);
    expect(held.body).toMatchObject({ reason: { code: 'config_level_insufficient' } });
    expect((await heldRequest(w, held.body)).headRef).toBe(`held:${sessionId}`);
  });

  test('AD29: a root section edit by a member with only that section right: 200; the /Config level does not gate the root', async () => {
    const w = await workspace();
    const settings = await personWithId(w, { actions: [...READS, 'project.settings.write'] }, 'settings');
    const root = fx.fileAtHead(w, 'kortix.yaml')!.replace('  name: Synthetic\n', '  name: Renamed by settings\n');
    const saved = await change(w, settings.bearer, [{ path: 'kortix.yaml', content: root }]);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    // The same member edits an agent file: they read it, so it is their suggestion.
    expect((await change(w, settings.bearer, [edit('alpha', 'By settings.')])).status).toBe(202);
  });
});

describe('A7.1 (AD13): an agent\'s permission lines need manage on its file', () => {
  test('a writer of the file changes a permission line: 202; a manager (project.agent.write, or a manage grant): 200; the prompt alone: 200', async () => {
    const w = await workspace();
    const withSecret = { path: 'agents/alpha.yaml', content: agentFile('alpha', 'Before.').replace('secrets: []', 'secrets: [ALPHA_KEY]') };
    const writer = await personWithId(w, { actions: READS }, 'filewriter');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: writer.userId }, 'write');
    const lines = await change(w, writer.bearer, [withSecret]);
    expect(lines.status).toBe(202);
    expect(String((lines.body.reason as { text: string }).text)).toContain('needs manage on /Agents/alpha.yaml; the writer has write');
    expect((await change(w, writer.bearer, [edit('beta', 'x')])).status).toBe(202);
    const prompt = await personWithId(w, { actions: READS }, 'prompt');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: prompt.userId }, 'write');
    expect((await change(w, prompt.bearer, [edit('alpha', 'Only the description.')])).status).toBe(200);
    const manager = await personWithId(w, { actions: [...READS, AGENT] }, 'manager');
    expect((await change(w, manager.bearer, [{ ...withSecret, content: fx.fileAtHead(w, 'agents/alpha.yaml')!.replace('secrets: []', 'secrets: [ALPHA_KEY]') }])).status).toBe(200);
    const granted = await personWithId(w, { actions: READS }, 'grantmanager');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: granted.userId }, 'manage');
    const next = fx.fileAtHead(w, 'agents/alpha.yaml')!.replace('connectors: []', 'connectors: [gmail]');
    expect((await change(w, granted.bearer, [{ path: 'agents/alpha.yaml', content: next }])).status).toBe(200);
  });

  test('T5: a `connectors:` block smuggled into an agent file asks project.connector.write (a service account: 403 with that action)', async () => {
    const w = await workspace();
    const sa = await createServiceAccount({ accountId: w.accountId, name: `write-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `write-sa-${roleId.slice(0, 8)}`, name: 'Synthetic service role', scopeType: 'project' });
    // `project.gitops.push`: a service account saves directly through the version routes (it has no suggestion).
    await db.insert(iamRoleActions).values([...READS, 'project.gitops.push', AGENT].map((action) => ({ roleId, action })));
    await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: sa.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
    clearAuthorizeCaches();
    const smuggled = `${agentFile('alpha', 'Smuggles a connector.')}connectors:\n  - slug: synthetic-crm\n    provider: mcp\n    url: https://crm.example.test/mcp\n`;
    const refused = await change(w, sa.secret, [{ path: 'agents/alpha.yaml', content: smuggled }]);
    expect([refused.status, refused.body.action]).toEqual([403, 'project.connector.write']);
    // The same file without the block: its level (manage by project.agent.write) saves it.
    expect((await change(w, sa.secret, [edit('alpha', 'No connector.')])).status).toBe(200);
  });
});

describe('A2.4 (AD20 + AD28): an agent writes another agent\'s file only when it holds at least that agent', () => {
  test('a wider agent: 202; a narrower one: 200; one with a config grant the writer does not reach: 202', async () => {
    const w = await workspace();
    const gated = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'gated' });
    await storeGrant(w, 'config', '/Skills', { type: 'service_account', id: gated }, 'write');
    const session = async () => (await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, AUTOMERGE])).bearer.token;
    const wide = await change(w, await session(), [editWide('Edited by worker.')]);
    expect(wide.status).toBe(202);
    expect(String((wide.body.reason as { text: string }).text)).toContain('does not hold every grant of agent "wide"');
    expect((await change(w, await session(), [edit('narrow', 'Edited by worker.')])).status).toBe(200);
    expect((await change(w, await session(), [edit('gated', 'Edited by worker.')])).status).toBe(202);
    // An agent that writes skills reaches `gated`'s grant.
    const skills = (await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, SKILL, AUTOMERGE])).bearer.token;
    expect((await change(w, skills, [edit('gated', 'Edited by a wider worker.')])).status).toBe(200);
    // People: no AD20 block.
    const manager = await personWithId(w, { actions: [...READS, AGENT] }, 'peoplemanager');
    expect((await change(w, manager.bearer, [editWide('Edited by a person.')])).status).toBe(200);
  });
});

describe('A3.2 (AD17): a person with write on every held path reads and merges a suggestion', () => {
  test('author, accepter (no project.members.manage, no project.gitops.merge) and manager read it; a reader, or a writer of one path only, gets 404 on detail, diff, merge and the list', async () => {
    const w = await workspace();
    const GIT_READ = [...READS, 'project.gitops.read'];
    const suggester = await personWithId(w, { actions: GIT_READ }, 'suggester');
    const held = await change(w, suggester.bearer, [edit('alpha', 'Suggested, then accepted.'), { path: 'workflows/suggested.md', content: '# suggested\n' }]);
    expect(held.status).toBe(202);
    const cr = await heldRequest(w, held.body);
    const base = `/v1/projects/${w.projectId}/change-requests`;
    const detail = (token: string) => call({ ...w, token }, 'GET', `${base}/${cr.crId}`);
    const diff = (token: string) => call({ ...w, token }, 'GET', `${base}/${cr.crId}/diff`);
    const merge = (token: string) => call({ ...w, token }, 'POST', `${base}/${cr.crId}/merge`, {});
    const listed = async (token: string) => {
      const r = await call({ ...w, token }, 'GET', `${base}?status=all`);
      expect(r.status).toBe(200);
      return (r.body.change_requests as Array<{ cr_id: string }>).some((row) => row.cr_id === cr.crId);
    };

    // The author reads it.
    expect([(await detail(suggester.bearer)).status, await listed(suggester.bearer)]).toEqual([200, true]);
    // A reader of its paths, and a person who writes agents but not workflows: 404 everywhere, absent from the list.
    for (const [label, actions] of [['reader', GIT_READ], ['agentwriter', [...GIT_READ, AGENT]]] as const) {
      const other = await personWithId(w, { actions: [...actions] }, label);
      expect([(await detail(other.bearer)).status, (await diff(other.bearer)).status, (await merge(other.bearer)).status, await listed(other.bearer)]).toEqual([404, 404, 404, false]);
    }
    // A manager reads every request; without write on its paths their merge is refused by the level.
    const manager = await personWithId(w, { actions: [...GIT_READ, 'project.members.manage'] }, 'manager');
    expect((await detail(manager.bearer)).status).toBe(200);
    const refused = await merge(manager.bearer);
    expect([refused.status, refused.body.code, refused.body.action]).toEqual([403, 'config_level_insufficient', AGENT]);
    // A session that reads the request (its launcher wrote it) and holds project.gitops.merge: no session merges a suggestion.
    const session = await fx.agentSession(w, suggester.userId, [...AGENT_READS, AGENT, FILE, AUTOMERGE, 'project.gitops.merge']);
    const bySession = await merge(session.bearer.token);
    expect([bySession.status, bySession.body.code]).toEqual([403, 'CR_HELD_NEEDS_PERSON']);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('Before.');
    // Config grants of write on both paths make an accepter too.
    const granted = await personWithId(w, { actions: GIT_READ }, 'granted');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: granted.userId }, 'write');
    await storeGrant(w, 'config', '/Config/workflows', { type: 'user', id: granted.userId }, 'write');
    expect([(await detail(granted.bearer)).status, await listed(granted.bearer)]).toEqual([200, true]);

    // A writer of every held path, with neither project.members.manage nor project.gitops.merge: lists, reads, diffs and merges it.
    const writer = await personWithId(w, { actions: [...GIT_READ, AGENT, FILE] }, 'accepter');
    expect([await listed(writer.bearer), (await detail(writer.bearer)).status]).toEqual([true, 200]);
    const changed = await diff(writer.bearer);
    expect(changed.status).toBe(200);
    expect((changed.body.files as Array<{ path: string }>).map((f) => f.path).sort()).toEqual(['agents/alpha.yaml', 'workflows/suggested.md']);
    const merged = await merge(writer.bearer);
    expect(merged.status).toBe(200);
    const versionId = (merged.body.merge as { merge_commit_sha: string }).merge_commit_sha;
    expect(fx.headOf(w)).toBe(versionId);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('Suggested, then accepted.');
    expect(await fx.authorOf(w, versionId)).toMatchObject({ kind: 'person', id: suggester.userId });
    const [row] = await db.select().from(changeRequests).where(eq(changeRequests.crId, cr.crId));
    expect([row!.status, row!.mergedBy]).toEqual(['merged', writer.userId]);
    // Merged: its author and its merger still read it; a reader does not.
    expect([(await detail(writer.bearer)).status, await listed(writer.bearer), (await detail(suggester.bearer)).status]).toEqual([200, true, 200]);
    const reader = await personWithId(w, { actions: GIT_READ }, 'latereader');
    expect([(await detail(reader.bearer)).status, await listed(reader.bearer)]).toEqual([404, false]);
  });
});
