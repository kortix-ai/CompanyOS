/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * no record and no refusal names a file its reader may not read, and only a
 * person accepts an agent's held change (Drive-style Access Plan A8.3,
 * findings 8, 9 and 11 of the security review).
 *
 * The workspace started closed (AD55): nobody reads a file by role.
 * - READER reads change requests by role and `/Skills/triage` by a share. The
 *   sessions of an agent they started, which reads every skill, suggest a
 *   change of `skills/triage` and one of `skills/vault`: READER reads why the
 *   first waits, and no sentence for the second. The owner reads both.
 * - WRITER may write `/Skills/triage`. A revert of a version that also
 *   changed `skills/vault` answers 403 and names no path.
 * - An agent's removal of a file it may not read answers as the removal of a
 *   file that does not exist: 404, for both.
 * - A person whose role reads and writes config, and a file at level none: 403
 *   whether the config holds it or not, and whatever it holds. An agent's write
 *   of the very bytes of a file it may not read is held, as any other write.
 * - A file name that spells the end of the sentence that names it hides no
 *   second file from the check.
 * - A service account with `project.gitops.merge` does not merge an agent's
 *   held change: 403 `CR_HELD_NEEDS_PERSON`. Flag off: it merges, as before.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createServiceAccount, ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { loadProjectRow } = await import('../projects/surface');
const { seedPathAccess } = await import('../projects/path-access-seed');
const { eq } = await import('drizzle-orm');
const { changeRequests, iamPolicies, iamRoleActions, iamRoles, projectSessions } = await import('@kortix/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-hidden-names-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-path-access-hidden-names'));
afterAll(() => world.teardown());

const skillMd = (name: string, text = `Synthetic ${name}.`) => `---\nname: ${name}\ndescription: ${text}\n---\n\n# ${name}\n`;
const FILES: Record<string, string> = {
  'kortix.yaml': ['default_agent: reader', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', '  vault: skills/vault', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n'),
  'agents/reader.yaml': agentFile('reader', LISTS.reader!, 'Reads things.'),
  'skills/triage/SKILL.md': skillMd('triage'),
  'skills/vault/SKILL.md': skillMd('vault'),
};
const READS = ['project.read', 'project.file.read', 'project.gitops.read', 'project.agent.read', 'project.skill.read'];

async function closedWorkspace() {
  const w = await workspaceAt('unseeded', FILES);
  await seedPathAccess((await loadProjectRow(w.projectId))!, { general: 'none' });
  clearAuthorizeCaches();
  return w;
}
const save = (as: Workspace, files: Record<string, string>, removes: string[] = []) =>
  call(as, 'POST', `/v1/projects/${as.projectId}/config/changes`, {
    base: fx.headOf(as),
    message: 'synthetic: a change',
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes,
  });
const requestOf = (r: { status: number; body: Record<string, unknown> }) => {
  expect([r.status, r.body.status]).toEqual([202, 'held']);
  return (r.body.change_request as { cr_id: string }).cr_id;
};
/** An agent session of `reader` on `w` that `launcher` started; `grants`: the agent's shares. */
async function session(w: Workspace, grants: Record<string, 'read' | 'write'>, launcher = w.owner) {
  const id = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
  for (const [path, level] of Object.entries(grants)) await storeGrant(w, 'config', path, { type: 'service_account', id }, level);
  clearAuthorizeCaches();
  return (await fx.agentSession(w, launcher, [...READS, 'project.file.write', 'project.skill.write', 'project.config.automerge'], 'reader', { repository_access: false, repository_access_view: true })).bearer;
}

describe("a held change's record (finding 8)", () => {
  test('the person who started the session reads why a change waits only when they may read the file it names; the owner always', async () => {
    const w = await closedWorkspace();
    const reader = await personWithId(w, { actions: READS }, 'reader');
    await storeGrant(w, 'config', '/Skills/triage', { type: 'user', id: reader.userId }, 'read');
    const agents = [await session(w, { '/Skills': 'read' }, reader.userId), await session(w, {}, reader.userId)];
    const suggested = async (skill: string) =>
      requestOf(await save(agents.pop()!, { [`skills/${skill}/SKILL.md`]: skillMd(skill, 'Edited.') }));
    const requests = [await suggested('triage'), await suggested('vault')];
    /** The sentence of each request in the list and in its own read; null: left out. */
    const why = async (as: Workspace) => {
      const list = await call(as, 'GET', `/v1/projects/${w.projectId}/change-requests?status=all`);
      type Row = { cr_id: string; metadata: { held_change: { detail: string | null } } };
      return Promise.all(
        requests.map(async (crId) => {
          const show = await call(as, 'GET', `/v1/projects/${w.projectId}/change-requests/${crId}`);
          expect([list.status, show.status]).toEqual([200, 200]);
          const row = (list.body.change_requests as Row[]).find((cr) => cr.cr_id === crId)!;
          const shown = show.body.change_request as Row;
          expect(shown.metadata.held_change.detail).toBe(row.metadata.held_change.detail);
          return shown.metadata.held_change.detail;
        }),
      );
    };
    const sentence = (skill: string) => `Saving this change needs write on /Skills/${skill}/SKILL.md. Its author has read there.`;
    expect(await why(fx.as(w, reader.bearer))).toEqual([sentence('triage'), null]);
    expect(await why(w)).toEqual([sentence('triage'), sentence('vault')]);
  });
});

describe("a held change's record whose file name spells the end of its sentence", () => {
  test('a reader of the first half of the name reads no sentence: it names a file closed to them', async () => {
    const w = await closedWorkspace();
    const reader = await personWithId(w, { actions: READS }, 'reader');
    const odd = 'workflows/open.md. Its author has read there/closed.md';
    expect((await save(w, { 'workflows/open.md': '# open\n', [odd]: '# closed\n' })).status).toBe(200);
    await storeGrant(w, 'config', '/Config/workflows/open.md', { type: 'user', id: reader.userId }, 'read');
    const agent = await session(w, { '/Config/workflows': 'read' }, reader.userId);
    const crId = requestOf(await save(agent, { [odd]: '# edited\n' }));
    const detail = async (as: Workspace) =>
      ((await call(as, 'GET', `/v1/projects/${w.projectId}/change-requests/${crId}`)).body.change_request as { metadata: { held_change: { detail: string | null } } }).metadata.held_change.detail;
    expect(await detail(w)).toContain('closed.md');
    expect(await detail(fx.as(w, reader.bearer))).toBeNull();
  });
});

describe('a refusal (finding 9)', () => {
  test('a revert of a version that changed a file the person may not read answers 403 and names no path', async () => {
    const w = await closedWorkspace();
    const writer = await personWithId(w, { actions: [...READS, 'project.file.write', 'project.skill.write'] }, 'writer');
    await storeGrant(w, 'config', '/Skills/triage', { type: 'user', id: writer.userId }, 'write');
    const both = await save(w, { 'skills/triage/SKILL.md': skillMd('triage', 'Second.'), 'skills/vault/SKILL.md': skillMd('vault', 'Second.') });
    expect(both.status).toBe(200);
    const version = (both.body.version as { id: string }).id;
    const r = await call(fx.as(w, writer.bearer), 'POST', `/v1/projects/${w.projectId}/config/versions/${version}/revert`, {});
    expect([r.status, r.body.code, JSON.stringify(r.body).includes('vault')]).toEqual([403, 'config_level_insufficient', false]);
    expect(fx.headOf(w)).toBe(version);
    expect((await call(w, 'POST', `/v1/projects/${w.projectId}/config/versions/${version}/revert`, {})).status).toBe(200);
  });

  test("an agent's removal of a file it may not read answers as the removal of a file that does not exist", async () => {
    const w = await closedWorkspace();
    const agent = await session(w, { '/Skills/triage': 'write' });
    const [hidden, missing] = [await save(agent, {}, ['skills/vault/SKILL.md']), await save(agent, {}, ['skills/vault/other.md'])];
    expect([hidden.status, hidden.body.code]).toEqual([404, 'config_file_not_found']);
    expect([missing.status, missing.body]).toEqual([hidden.status, hidden.body]);
    // A file it reads is held or saved as before; a missing file it may read is named.
    const own = await save(agent, {}, ['skills/triage/other.md']);
    expect([own.status, own.body.code]).toEqual([400, 'config_path_not_found']);
  });
});

describe("a person's change of a config file nobody shared with them", () => {
  test('answers 403, saves and suggests nothing, and never tells whether the config holds the file or what it holds', async () => {
    const w = await closedWorkspace();
    const person = await personWithId(w, { actions: [...READS, 'project.file.write', 'project.skill.write', 'project.agent.write'] }, 'person');
    await storeGrant(w, 'config', '/Skills/triage', { type: 'user', id: person.userId }, 'write');
    const as = fx.as(w, person.bearer);
    /** Each pair differs only in what the config holds: the answers differ only in the path the person sent. */
    const alike = async (one: [string, () => ReturnType<typeof save>], other: [string, () => ReturnType<typeof save>]) => {
      const answers = [await one[1](), await other[1]()].map((r) => ({ status: r.status, body: r.body }));
      const masked = answers.map((r, i) => JSON.stringify(r).replaceAll([one, other][i]![0], '<path>'));
      expect([answers[0]!.status, answers[0]!.body.code]).toEqual([403, 'config_level_insufficient']);
      expect(masked[1]).toBe(masked[0]);
    };
    const remove = (path: string) => () => save(as, {}, [path]);
    await alike(['vault/SKILL.md', remove('skills/vault/SKILL.md')], ['vault/other.md', remove('skills/vault/other.md')]);
    const write = (path: string, content: string) => () => save(as, { [path]: content });
    const vault = 'skills/vault/SKILL.md';
    await alike([vault, write(vault, FILES[vault]!)], [vault, write(vault, skillMd('vault', 'A guess.'))]);
    // A file where the config holds a folder, and where it holds nothing.
    await alike(['vault', write('skills/vault', 'x')], ['ghost', write('skills/ghost', 'x')]);
    expect(await db.select().from(changeRequests).where(eq(changeRequests.projectId, w.projectId))).toEqual([]);
    // A file they write: a missing one is named, an existing one is removed.
    const own = await save(as, {}, ['skills/triage/other.md']);
    expect([own.status, own.body.code]).toEqual([400, 'config_path_not_found']);
  });
});

describe("an agent's write of a file it may not read", () => {
  test('is held whether or not it equals the file; of a file it reads, an equal write changes nothing', async () => {
    const w = await closedWorkspace();
    const vault = 'skills/vault/SKILL.md';
    const triage = 'skills/triage/SKILL.md';
    const agents = [await session(w, { '/Skills/triage': 'read' }), await session(w, {}), await session(w, {})];
    const equal = await save(agents[0]!, { [vault]: FILES[vault]! });
    const other = await save(agents[1]!, { [vault]: skillMd('vault', 'A guess.') });
    expect([equal.status, other.status]).toEqual([202, 202]);
    const same = await save(agents[2]!, { [triage]: FILES[triage]! });
    expect([same.status, same.body.noop]).toEqual([200, true]);
  });
});

describe("who merges an agent's held change (finding 11)", () => {
  /** A service account of `w` whose project role holds the merge and the writes. */
  async function robot(w: Workspace) {
    const account = await createServiceAccount({ accountId: w.accountId, name: `robot-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `robot-${roleId.slice(0, 8)}`, name: 'Synthetic robot', scopeType: 'project' });
    await db.insert(iamRoleActions).values([...READS, 'project.gitops.merge', 'project.file.write', 'project.skill.write'].map((action) => ({ roleId, action })));
    await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: account.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
    clearAuthorizeCaches();
    return { id: account.serviceAccountId, bearer: fx.as(w, account.secret) };
  }
  /** The held change request of `r`, its session open to the whole workspace: the service account reads it. */
  const shared = async (r: Parameters<typeof requestOf>[0]) => {
    const crId = requestOf(r);
    const [cr] = await db.select({ session: changeRequests.originSessionId }).from(changeRequests).where(eq(changeRequests.crId, crId));
    await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, cr!.session!));
    return crId;
  };
  const merge = (as: Workspace, crId: string) => call(as, 'POST', `/v1/projects/${as.projectId}/change-requests/${crId}/merge`, { expected_revision: 1 });

  test('path_access on: a service account gets 403 CR_HELD_NEEDS_PERSON and nothing is saved; the owner merges', async () => {
    const w = await closedWorkspace();
    const bot = await robot(w);
    await storeGrant(w, 'config', '/Skills', { type: 'service_account', id: bot.id }, 'manage');
    const crId = await shared(await save(await session(w, { '/Skills': 'read' }), { 'skills/triage/SKILL.md': skillMd('triage', 'Edited.') }));
    const head = fx.headOf(w);
    const refused = await merge(bot.bearer, crId);
    expect([refused.status, refused.body.code, fx.headOf(w)]).toEqual([403, 'CR_HELD_NEEDS_PERSON', head]);
    expect((await merge(w, crId)).status).toBe(200);
  });

  test('path_access off: the service account merges it, as before', async () => {
    const w = await workspaceAt('off', FILES);
    const bot = await robot(w);
    const agent = (await fx.agentSession(w, w.owner, [...READS, 'project.file.write', 'project.skill.write'], 'reader')).bearer;
    const crId = await shared(await save(agent, { 'skills/triage/SKILL.md': skillMd('triage', 'Edited.') }));
    expect((await merge(bot.bearer, crId)).status).toBe(200);
  });
});
