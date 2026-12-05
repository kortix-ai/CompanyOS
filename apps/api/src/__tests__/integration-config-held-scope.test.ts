/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a held config change and the caller's
 * agent and skill scope (Config Volume Plan P4.4). The diff and the merge
 * ask one scope, the file routes' rule (`resourceDenierAtRef`), at the head
 * and at the held change's bases:
 *
 * - The diff leaves a hidden path out of `files`, the counts and the patch,
 *   open and merged.
 * - The merge of a held change that writes a hidden path answers 404
 *   `config_file_not_found`, names no path and saves nothing; the request
 *   stays open with its files. A path hidden only at a held base is hidden
 *   too: a merge never lands a path its diff hides.
 * - The request's record (`metadata.held_change`), which every reader of
 *   the request reads, names no file of a secret finding.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER, FAKE_TOKEN } = await import('./helpers/held-change-fixtures');
const { eq } = await import('drizzle-orm');
const { changeRequests } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { upsertResourceGrant } = await import('../iam');
const { saveConfigChange } = await import('../projects/lib/config-save');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-scope');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-helds-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-scope.test.ts');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

/** What an agent session needs to reach the config version routes and write an agent's prompt file. */
const SESSION_GRANT = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.agent.write'];
const configPath = (w: Workspace, rest: string) => `/v1/workspaces/${w.projectId}/config${rest}`;
const filePath = (w: Workspace, path: string) => `/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(path)}`;

/** ROSTER with `secretive`, whose prompt file is `agents/secretive.md`. */
const SCOPED = ROSTER.replace(
  '  narrow:\n',
  '  secretive:\n    tools: "*"\n    kortix_permissions: [project.agent.write]\n    connectors: []\n    secrets: []\n    prompt_file: agents/secretive.md\n  narrow:\n',
);

/**
 * A workspace served from its config volume with SCOPED, the prompt file
 * `agents/secretive.md` and `volume`. `secretive` is granted to the owner
 * alone, so the scope applies to `manager` (every action of the system
 * Manager role) and hides that file from them.
 */
async function scopedWorkspace(volume: Record<string, string> = {}) {
  const { w, writers } = await fx.served({}, { 'agents/secretive.md': 'Synthetic hidden prompt v1.\n', ...volume }, SCOPED);
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'secretive', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
  const manager = await fx.personWithout(w, []);
  // The scope applies to the manager: the file routes hide the prompt file.
  expect((await call(manager.bearer, 'GET', filePath(w, 'agents/secretive.md'))).status).toBe(404);
  return { w, writers, manager };
}

/** A new agent session on `w` that may not automerge writes `files` over HTTP on the head: held (202). The request's id. */
async function hold(w: Workspace, launcher: string, files: Record<string, string>): Promise<string> {
  const { bearer } = await fx.agentSession(w, launcher, SESSION_GRANT);
  const r = await call(bearer, 'POST', configPath(w, '/changes'), {
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes: [],
    base: fx.headOf(w),
    message: 'synthetic: held',
  });
  expect(r).toMatchObject({ status: 202, body: { held: true } });
  return (r.body.change_request as { cr_id: string }).cr_id;
}

/** The status of request `crId`. */
async function statusOf(crId: string): Promise<string> {
  return (await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, crId)))[0]!.status;
}

describe("the held diff applies the caller's agent and skill scope", () => {
  test('a member scoped out of an agent: the diff of an open and of a merged held change leaves out its prompt file (files, counts, patch); the owner sees every file', async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    expect((await call(manager.bearer, 'GET', filePath(w, 'docs/open.md'))).status).toBe(200);

    const project = (await loadProjectRow(w.projectId))!;
    const session = await fx.agentSession(w, writers.ownerId, ['project.agent.write', 'project.file.write']);
    const held = await saveConfigChange(
      session.writer,
      project,
      { files: [{ path: 'agents/secretive.md', content: 'Synthetic hidden prompt v2.\n' }, { path: 'docs/open.md', content: 'open v2\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: two files' },
      'docs/open.md',
    );
    expect(held).toMatchObject({ held: true, status: 202 });
    const crId = (held as { changeRequest: { crId: string } }).changeRequest.crId;

    const hidden = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(hidden.status).toBe(200);
    expect(hidden.body).toMatchObject({ files: [{ path: 'docs/open.md', status: 'modified', additions: 1, deletions: 1 }], files_changed: 1, additions: 1, deletions: 1, patch_truncated: false });
    expect(hidden.body.patch).toContain('+open v2');
    expect(JSON.stringify(hidden.body)).not.toContain('secretive');
    const full = await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect((full.body.files as Array<{ path: string }>).map((f) => f.path)).toEqual(['agents/secretive.md', 'docs/open.md']);
    expect(full.body.patch).toContain('+Synthetic hidden prompt v2.');

    // Merged: the version its merge saved, against the version before it, under the same rule.
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    const mergedHidden = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(mergedHidden.status).toBe(200);
    expect(mergedHidden.body).toMatchObject({ files: [{ path: 'docs/open.md' }], files_changed: 1, additions: 1, deletions: 1 });
    expect(JSON.stringify(mergedHidden.body)).not.toContain('secretive');
    const mergedFull = await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect((mergedFull.body.files as Array<{ path: string }>).map((f) => f.path)).toEqual(['agents/secretive.md', 'docs/open.md']);
  });
});

describe("the merge applies the merging person's scope: a merge never lands a path its diff hides", () => {
  test("a manager scoped out of an agent merges a held change that writes its prompt: 404 config_file_not_found naming no path, nothing saved, the request open with its files; a held change of files the scope shows merges; the owner's merge saves the first", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n', 'docs/other.md': 'other v1\n' });
    const hidden = await hold(w, writers.ownerId, { 'agents/secretive.md': 'Synthetic hidden prompt v2.\n', 'docs/open.md': 'open v2\n' });
    const shown = await hold(w, writers.ownerId, { 'docs/other.md': 'other v2\n' });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${hidden}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found', error: 'File not found. Nothing was merged.' } });
    expect(JSON.stringify(refused.body)).not.toContain('secretive');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(hidden)).toBe('open');
    expect((await fx.heldFiles(hidden)).map((f) => f.path)).toEqual(['agents/secretive.md', 'docs/open.md']);

    // The scope refuses a hidden path only: the manager merges a change of files it shows.
    expect((await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${shown}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'docs/other.md')).toBe('other v2\n');

    // The refusal released its merge claim: the owner's merge saves both files at once.
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${hidden}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/secretive.md')).toBe('Synthetic hidden prompt v2.\n');
    expect(fx.fileAtHead(w, 'docs/open.md')).toBe('open v2\n');
    expect(await statusOf(hidden)).toBe('merged');
  });

  test("a path hidden only at the held change's base (its agent left the manifest since): the diff leaves it out and the merge answers 404; the owner's merge saves it", async () => {
    const { w, writers, manager } = await scopedWorkspace();
    const crId = await hold(w, writers.ownerId, { 'agents/secretive.md': 'Synthetic hidden prompt v2.\n' });
    // The owner takes `secretive` out of the manifest: at the head, the file is no agent's, and the manager reads it.
    const left = await call(w, 'POST', configPath(w, '/changes'), { files: [{ path: 'kortix.yaml', content: ROSTER }], removes: [], base: fx.headOf(w), message: 'synthetic: secretive leaves' });
    expect(left.status).toBe(200);
    expect((await call(manager.bearer, 'GET', filePath(w, 'agents/secretive.md'))).status).toBe(200);
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [], files_changed: 0 } });
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/secretive.md')).toBe('Synthetic hidden prompt v2.\n');
  });
});

describe("the request's record names no file of a secret finding", () => {
  test("a secret in a hidden prompt file holds the change: the scoped manager's read and list of the request name neither the file nor its line; the owner's merge names the finding", async () => {
    const { w, writers, manager } = await scopedWorkspace();
    const crId = await hold(w, writers.ownerId, { 'agents/secretive.md': `Synthetic prompt ${FAKE_TOKEN}\n` });

    const one = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}`));
    expect(one).toMatchObject({ status: 200, body: { change_request: { cr_id: crId, metadata: { held_change: { reason: 'config_secret_detected' } } } } });
    expect(String((one.body.change_request as { metadata: { held_change: { detail: unknown } } }).metadata.held_change.detail)).toContain('looks like a secret');
    const list = await call(manager.bearer, 'GET', fx.changeRequestsPath(w));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain(crId);
    for (const body of [one.body, list.body]) expect(JSON.stringify(body)).not.toContain('secretive');

    // A person whose scope shows every held file reads each finding at the merge.
    const merge = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(merge).toMatchObject({ status: 409, body: { code: 'CR_SECRET_DETECTED', findings: [{ file: 'agents/secretive.md', line: 1 }] } });
    expect(await statusOf(crId)).toBe('open');
  });
});
