/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): an agent's config change that a person
 * must decide is held, and the change request routes serve it (Config Volume
 * Plan P4.4).
 *
 * On a workspace served from its config volume, an agent session's change
 * waits as a change request instead of a version when the agent may not
 * automerge (flag `change_request_automerge` off, or no
 * `project.config.automerge`), or when check 2, 3, 4 or 5 of
 * `applyConfigChange` refuses it. Checks 1 and 6 still refuse. A person, a
 * system write and a workspace served from git answer as before.
 *
 * The change request routes serve a held change in today's shapes: list,
 * read, diff, merge preview, merge (a version with the merging person as
 * author), close. One open held change per session; the 7-day expiry closes
 * it like any change request a session opened.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedConfigWriters } = await import('./helpers/config-change-writers');
const { and, eq, sql } = await import('drizzle-orm');
const { changeRequests, configVersionPaths, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { ChangeRequestSchema } = await import('@kortix/api-contract');
const { db } = await import('../shared/db');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { tokenCredential } = await import('../iam/actor');
const { saveConfigChange, systemConfigWriter } = await import('../projects/lib/config-save');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { runChangeRequestExpiryTick } = await import('../projects/change-request-expiry');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { ManifestWriteRefusedError } = await import('../projects/manifest-io');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-changes');
const { fileAt, tipOf, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-held-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-changes.test.ts');
  fake.install();
  // The git writer pushes to a local bare repository without a token.
  process.env.KORTIX_LOCAL_DEV = '1';
  // The expiry's session notice stays in its batch: no delivery runs in this file.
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
  remove();
});

const DAY = 24 * 60 * 60 * 1000;

/** Three agents: `worker` (the governed sessions' agent), `narrow` (less) and `wide` (also `project.skill.write`). */
const ROSTER = [
  'default_agent: worker',
  'agents:',
  '  worker:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write, project.file.write]',
  '    connectors: []',
  '    secrets: []',
  '  wide:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write, project.file.write, project.skill.write]',
  '    connectors: []',
  '    secrets: []',
  '  narrow:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write]',
  '    connectors: []',
  '    secrets: []',
  '',
].join('\n');

/** Synthetic, assembled at runtime: no literal a secret scanner flags. */
const FAKE_TOKEN = ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 7) % 26]).join('')].join('_');

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const fileAtHead = (w: Workspace, path: string) => {
  const content = volumeOf(w).get(headOf(w))!.get(path);
  return typeof content === 'string' ? content : content === undefined ? null : new TextDecoder().decode(content);
};
const as = (w: Workspace, token: string): Workspace => ({ ...w, token });
const commitsSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'commit');
const changeRequestsPath = (w: Workspace, rest = '') => `/v1/projects/${w.projectId}/change-requests${rest}`;

/**
 * A workspace served from its config volume (ROSTER on git and on the
 * volume, plus `volume`), with the project flags `flags` on, and its writers.
 */
async function served(flags: { automerge?: boolean; lifecycle?: boolean } = {}, volume: Record<string, string> = {}) {
  const w = await workspace('on', { main: { 'kortix.yaml': ROSTER }, volume: { 'kortix.yaml': ROSTER, ...volume } });
  await db
    .update(projects)
    .set({
      metadata: {
        experimental: { config_volume: true, change_request_automerge: flags.automerge === true, change_request_lifecycle: flags.lifecycle === true },
        // The idle clock of the 7-day expiry runs from long before this test.
        ...(flags.lifecycle ? { change_request_lifecycle_on_at: '2026-01-01T00:00:00.000Z' } : {}),
      },
    })
    .where(eq(projects.projectId, w.projectId));
  const writers = await seedConfigWriters(w.projectId, w.accountId, 'cvhc');
  return { w, writers };
}

/** A new governed session of `worker` on `w` whose grant holds `permissions`, launched by `launcher`, and its bearer. */
async function agentSession(w: Workspace, launcher: string, permissions: string[]) {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: 'worker', createdBy: launcher });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, status: 'active', externalId: `cvhc-${sessionId.slice(0, 8)}` });
  const grant = { agent: 'worker', permissions, connectors: [], env: [], apps: [] };
  const token = await createAccountToken({
    accountId: w.accountId,
    userId: launcher,
    projectId: w.projectId,
    sessionId,
    name: 'synthetic-held-session',
    agentGrant: grant,
    serviceAccountId: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }),
  });
  const actor = { userId: launcher, accountId: w.accountId, credential: await tokenCredential(token.tokenId, w.accountId, sessionId), ctx: {} };
  // The writer a request of this session hands to `saveConfigChange`.
  const writer = async () => ({ actor, authType: 'pat', sessionPrincipal: true, agentGrant: grant, sessionId });
  return { sessionId, bearer: as(w, token.secretKey), writer };
}

/** The change requests of `w`'s project, oldest first. */
async function requestsOf(w: Workspace) {
  return db.select().from(changeRequests).where(eq(changeRequests.projectId, w.projectId)).orderBy(changeRequests.number);
}

/** The held files of change request `crId`: path, content (null: a remove) and mode. */
async function heldFiles(crId: string) {
  const rows = await db.execute<{ path: string; content: string | null; mode: number | null }>(
    sql`select path, convert_from(content, 'UTF8') as content, mode from kortix.config_held_files where cr_id = ${crId}::uuid order by path`,
  );
  return [...rows];
}

/** The author the path index recorded for `versionId`. */
async function authorOf(w: Workspace, versionId: string) {
  const rows = await db
    .select({ kind: configVersionPaths.authorKind, id: configVersionPaths.authorId, message: configVersionPaths.message })
    .from(configVersionPaths)
    .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)));
  return rows[0] ?? null;
}

describe('when a change is held', () => {
  test('an agent session without project.config.automerge, flag off: 202 held with change request #N, nothing on the volume, no metadata mirror', async () => {
    const { w, writers } = await served();
    const agent = as(w, writers.agentToken);
    const base = headOf(w);
    const mark = fake.writes.length;

    const r = await call(agent, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(r.status).toBe(202);
    const [cr] = await requestsOf(w);
    expect(r.body).toEqual({
      ok: true,
      default_agent: 'narrow',
      held: true,
      change_request: { cr_id: cr!.crId, number: cr!.number, url: expect.stringContaining(`/workspaces/${w.projectId}/review?id=cr%3A${cr!.crId}`) },
      message: expect.stringContaining(`change request #${cr!.number}`),
    });
    expect(headOf(w)).toBe(base);
    expect(commitsSince(mark)).toEqual([]);
    expect(cr).toMatchObject({ status: 'open', baseRef: 'main', headRef: `held:${writers.sessionId}`, originSessionId: writers.sessionId, createdBy: writers.ownerId });
    expect((cr!.metadata as { held_change: { reason: string } }).held_change.reason).toBe('automerge');
    expect(await heldFiles(cr!.crId)).toEqual([{ path: 'kortix.yaml', content: ROSTER.replace('default_agent: worker', 'default_agent: narrow'), mode: 0o644 }]);
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    expect((row!.metadata as Record<string, unknown>).default_agent).toBeUndefined();
  });

  test('flag on, the agent lacks project.config.automerge: held', async () => {
    const { w, writers } = await served({ automerge: true });
    const base = headOf(w);
    const r = await call(as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(r).toMatchObject({ status: 202, body: { held: true } });
    expect(headOf(w)).toBe(base);
    expect(await requestsOf(w)).toHaveLength(1);
  });

  test('flag off, the agent holds project.config.automerge: held (the flag decides first)', async () => {
    const { w, writers } = await served();
    const { bearer } = await agentSession(w, writers.ownerId, ['project.agent.write', 'project.config.automerge']);
    const base = headOf(w);
    const r = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(r).toMatchObject({ status: 202, body: { held: true } });
    expect(headOf(w)).toBe(base);
    const [cr] = await requestsOf(w);
    expect((cr!.metadata as { held_change: { reason: string } }).held_change.reason).toBe('automerge');
  });

  test("My Kortix's change: saved as before (it acts as the person who starts its session), never held", async () => {
    const { w, writers } = await served();
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: 'mykortix', createdBy: writers.ownerId });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, status: 'active', externalId: `cvhc-${sessionId.slice(0, 8)}` });
    // As the session mint writes it (platform/services/session-sandbox.ts): the platform grant, no service account.
    const token = await createAccountToken({
      accountId: w.accountId,
      userId: writers.ownerId,
      projectId: w.projectId,
      sessionId,
      name: 'synthetic-my-kortix',
      agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all', env: 'all' },
    });
    expect((await tokenCredential(token.tokenId, w.accountId, sessionId)).kind).toBe('pat');
    const r = await call(as(w, token.secretKey), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(r).toMatchObject({ status: 200, body: { ok: true, default_agent: 'narrow' } });
    expect(r.body.held).toBeUndefined();
    expect(fileAtHead(w, 'kortix.yaml')).toContain('default_agent: narrow');
    expect(await requestsOf(w)).toEqual([]);
  });

  test('flag on and the agent holds project.config.automerge: 200, saved as a version by the agent, no change request', async () => {
    const { w, writers } = await served({ automerge: true });
    const { bearer, sessionId } = await agentSession(w, writers.ownerId, ['project.agent.write', 'project.config.automerge']);
    const r = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(r).toMatchObject({ status: 200, body: { ok: true, default_agent: 'narrow' } });
    expect(r.body.held).toBeUndefined();
    expect(fileAtHead(w, 'kortix.yaml')).toContain('default_agent: narrow');
    expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'agent', id: sessionId });
    expect(await requestsOf(w)).toEqual([]);
  });

  test('flag on, automerge held, the change adds what looks like a secret (check 5): held, nothing on the volume', async () => {
    const { w, writers } = await served({ automerge: true });
    const { bearer } = await agentSession(w, writers.ownerId, ['project.agent.write', 'project.config.automerge']);
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/worker/config`);
    expect(read.status).toBe(200);
    const base = headOf(w);
    const r = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/agents/worker/config`, { ...(read.body.block as object), title: `synthetic ${FAKE_TOKEN}` });
    expect(r).toMatchObject({ status: 202, body: { held: true, agent: 'worker' } });
    expect(headOf(w)).toBe(base);
    const [cr] = await requestsOf(w);
    expect((cr!.metadata as { held_change: { reason: string } }).held_change.reason).toBe('config_secret_detected');
    expect((await heldFiles(cr!.crId)).map((f) => f.path)).toEqual(['kortix.yaml']);
  });

  test('flag on, automerge held, a section the agent may not touch (check 3): held through the trigger writer, nothing on the volume', async () => {
    // The hand-written log trigger is re-rendered on save: the volume asks what its route asks of a create (project.gitops.read).
    const MERGED = `${ROSTER}triggers:\n  - slug: side-merged\n    type: log\n    events: [change_request.merged]\n    prompt: synthetic\n`;
    const { w, writers } = await served({ automerge: true }, { 'kortix.yaml': MERGED });
    const { bearer } = await agentSession(w, writers.ownerId, ['project.trigger.update', 'project.config.automerge']);
    const base = headOf(w);
    const r = await call(bearer, 'PATCH', `/v1/projects/${w.projectId}/triggers/side-merged`, { enabled: false });
    expect(r).toMatchObject({ status: 202, body: { held: true } });
    expect(headOf(w)).toBe(base);
    const [cr] = await requestsOf(w);
    expect((cr!.metadata as { held_change: { reason: string } }).held_change.reason).not.toBe('automerge');
  });

  test('flag on, automerge held, a grant escalation (check 4) at the write door: held; the HTTP writers refuse it at the route first (403, as before)', async () => {
    const { w, writers } = await served({ automerge: true });
    const { bearer, writer } = await agentSession(w, writers.ownerId, ['project.agent.write', 'project.config.automerge']);
    const routed = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'wide' });
    expect(routed).toMatchObject({ status: 403, body: { code: 'agent_grant_escalation' } });
    expect(await requestsOf(w)).toEqual([]);

    const base = headOf(w);
    const project = (await loadProjectRow(w.projectId))!;
    const escalated = ROSTER.replace('    kortix_permissions: [project.agent.write]\n', '    kortix_permissions: [project.agent.write, project.skill.write]\n');
    const saved = await saveConfigChange(writer, project, { files: [{ path: 'kortix.yaml', content: escalated }], removes: [], base, message: 'synthetic: widen narrow' }, 'kortix.yaml');
    expect(saved).toMatchObject({ ok: false, held: true, status: 202, code: 'config_change_held' });
    expect(headOf(w)).toBe(base);
    const [cr] = await requestsOf(w);
    expect((cr!.metadata as { held_change: { reason: string } }).held_change.reason).toBe('agent_grant_escalation');
  });

  test("a person's change: 200 saved, no change request; a system write: saved, no change request", async () => {
    const { w } = await served();
    const r = await call(w, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(r).toMatchObject({ status: 200, body: { ok: true, default_agent: 'narrow' } });
    expect(r.body.held).toBeUndefined();
    expect(fileAtHead(w, 'kortix.yaml')).toContain('default_agent: narrow');

    const project = (await loadProjectRow(w.projectId))!;
    const saved = await saveConfigChange(systemConfigWriter(w.accountId), project, {
      files: [{ path: 'kortix.yaml', content: ROSTER.replace('default_agent: worker', 'default_agent: wide') }], removes: [], base: headOf(w), message: 'synthetic: system write',
    }, 'kortix.yaml');
    expect(saved.ok).toBe(true);
    expect(fileAtHead(w, 'kortix.yaml')).toContain('default_agent: wide');
    expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'system' });
    expect(await requestsOf(w)).toEqual([]);
  });

  test('check 1 (a path that is no config path, an unknown base) and check 6 (an invalid manifest) still refuse an agent: nothing held', async () => {
    const { w, writers } = await served();
    const { writer } = await agentSession(w, writers.ownerId, ['project.agent.write', 'project.file.write']);
    const project = (await loadProjectRow(w.projectId))!;
    const base = headOf(w);

    const content = await saveConfigChange(writer, project, { files: [{ path: 'memory/notes.md', content: 'synthetic\n' }], removes: [], base, message: 'synthetic' }, 'memory/notes.md');
    expect(content).toMatchObject({ ok: false, status: 400, code: 'config_path_invalid' });
    const unknown = await saveConfigChange(writer, project, { files: [{ path: 'kortix.yaml', content: ROSTER }], removes: [], base: `vc_${'9'.padStart(26, '0')}`, message: 'synthetic' }, 'kortix.yaml');
    expect(unknown).toMatchObject({ ok: false, status: 409, conflict: true });
    await expect(
      saveConfigChange(writer, project, { files: [{ path: 'kortix.yaml', content: 'default_agent: 42\nagents: nope\n' }], removes: [], base, message: 'synthetic' }, 'kortix.yaml'),
    ).rejects.toBeInstanceOf(ManifestWriteRefusedError);
    expect(headOf(w)).toBe(base);
    expect(await requestsOf(w)).toEqual([]);
  });

  test('a workspace served from git: the agent session saves as before (200 on git), no change request', async () => {
    const w = await workspace('off', { main: { 'kortix.yaml': ROSTER } });
    const writers = await seedConfigWriters(w.projectId, w.accountId, 'cvhc');
    const r = await call(as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(r).toMatchObject({ status: 200, body: { ok: true, default_agent: 'narrow' } });
    expect(fileAt(w.bare, 'kortix.yaml')).toContain('default_agent: narrow');
    expect(await requestsOf(w)).toEqual([]);
  });

  test('a workspace served from git, at the write door: a change check 5 refuses still refuses the agent (422), nothing held, git unchanged', async () => {
    const w = await workspace('off', { main: { 'kortix.yaml': ROSTER } });
    const writers = await seedConfigWriters(w.projectId, w.accountId, 'cvhc');
    const { writer } = await agentSession(w, writers.ownerId, ['project.agent.write']);
    const project = (await loadProjectRow(w.projectId))!;
    const tip = tipOf(w.bare);
    const secret = ROSTER.replace('default_agent: worker', `default_agent: worker\n# synthetic ${FAKE_TOKEN}`);
    const saved = await saveConfigChange(writer, project, { files: [{ path: 'kortix.yaml', content: secret }], removes: [], base: tip, message: 'synthetic: secret on git' }, 'kortix.yaml');
    expect(saved).toMatchObject({ ok: false, status: 422, code: 'config_secret_detected' });
    expect(tipOf(w.bare)).toBe(tip);
    expect(await requestsOf(w)).toEqual([]);
  });
});

describe('the change request routes serve a held change', () => {
  test('list and read answer it in the change request shape; diff, merge preview, then merge: a version with the merging person as author, the files deleted', async () => {
    const { w, writers } = await served();
    const base = headOf(w);
    const held = await call(as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(held.status).toBe(202);
    const { cr_id: crId, number } = held.body.change_request as { cr_id: string; number: number };

    const list = await call(w, 'GET', changeRequestsPath(w, `?origin_session_id=${writers.sessionId}`));
    expect(list.status).toBe(200);
    const listed = (list.body.change_requests as Array<Record<string, unknown>>).find((cr) => cr.cr_id === crId)!;
    expect(ChangeRequestSchema.safeParse(listed).success).toBe(true);
    expect(listed).toMatchObject({
      cr_id: crId,
      number,
      title: 'chore: set default agent to narrow',
      description: 'chore: set default agent to narrow',
      base_ref: 'main',
      head_ref: `held:${writers.sessionId}`,
      status: 'open',
      head_commit_sha: null,
      base_commit_sha: null,
      origin_session_id: writers.sessionId,
      created_by: writers.ownerId,
      merged_at: null,
      merged_by: null,
      merge_commit_sha: null,
      closed_at: null,
      closed_by: null,
      metadata: { held_change: { base, author: { kind: 'agent', id: writers.sessionId, label: 'worker' } } },
    });
    const read = await call(w, 'GET', changeRequestsPath(w, `/${number}`));
    expect(read).toMatchObject({ status: 200, body: { change_request: { cr_id: crId, status: 'open', head_ref: `held:${writers.sessionId}`, head_commit_sha: null } } });

    const diff = await call(w, 'GET', changeRequestsPath(w, `/${crId}/diff`));
    expect(diff.status).toBe(200);
    expect(diff.body).toMatchObject({
      cr_id: crId,
      base_ref: 'main',
      head_ref: `held:${writers.sessionId}`,
      base_sha: base,
      merge_base: base,
      files: [{ path: 'kortix.yaml', old_path: null, status: 'modified', additions: 1, deletions: 1 }],
      files_changed: 1,
      additions: 1,
      deletions: 1,
      patch_truncated: false,
    });
    expect(diff.body.patch).toMatch(/^diff --git a\/kortix\.yaml b\/kortix\.yaml\nindex [0-9a-f]{7}\.\.[0-9a-f]{7} 100644\n--- a\/kortix\.yaml\n\+\+\+ b\/kortix\.yaml\n/);
    expect(diff.body.patch).toContain('-default_agent: worker\n+default_agent: narrow\n');

    const preview = await call(w, 'GET', changeRequestsPath(w, `/${crId}/merge-preview`));
    expect(preview).toMatchObject({ status: 200, body: { base_sha: base, merge_base: base, can_merge: true, conflicts: [], is_up_to_date: false } });

    const merged = await call(w, 'POST', changeRequestsPath(w, `/${crId}/merge`), {});
    expect(merged.status).toBe(200);
    const version = headOf(w);
    expect(version).not.toBe(base);
    expect(fileAtHead(w, 'kortix.yaml')).toContain('default_agent: narrow');
    // The merging person (the workspace owner `w` signs in as) is the version's author, never the agent.
    expect(await authorOf(w, version)).toMatchObject({ kind: 'person', id: w.owner });
    expect(merged.body).toMatchObject({
      change_request: { cr_id: crId, status: 'merged', merged_by: w.owner, merge_commit_sha: null, head_commit_sha: null, base_commit_sha: null, metadata: { held_change: { base, version_id: version } } },
      merge: { merge_commit_sha: version, base_sha_before: base, base_sha_after: version },
      also_merged: [],
    });
    expect(typeof (merged.body.change_request as Record<string, unknown>).merged_at).toBe('string');
    expect(await heldFiles(crId)).toEqual([]);
    // Merged: a second merge answers as today, and a revert has no merge commit to revert.
    expect(await call(w, 'POST', changeRequestsPath(w, `/${crId}/merge`), {})).toMatchObject({ status: 409 });
    expect(await call(w, 'POST', changeRequestsPath(w, `/${crId}/revert`), {})).toMatchObject({ status: 409, body: { code: 'CR_REVERT_UNAVAILABLE' } });
  });

  test('close: closed as today, the files deleted; a reopen is refused (409 CR_HELD_REOPEN_REFUSED)', async () => {
    const { w, writers } = await served();
    const held = await call(as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    const closed = await call(w, 'POST', changeRequestsPath(w, `/${crId}/close`), {});
    expect(closed).toMatchObject({ status: 200, body: { cr_id: crId, status: 'closed', closed_by: w.owner } });
    expect(await heldFiles(crId)).toEqual([]);
    expect(await call(w, 'POST', changeRequestsPath(w, `/${crId}/reopen`), {})).toMatchObject({ status: 409, body: { code: 'CR_HELD_REOPEN_REFUSED' } });
    // A later held change of the session opens a new request.
    const again = await call(as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect((again.body.change_request as { cr_id: string }).cr_id).not.toBe(crId);
  });

  test('a merge after another write moved a held path: 409 MERGE_CONFLICT naming it, nothing saved, the request stays open with its files', async () => {
    const { w, writers } = await served();
    const held = await call(as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    expect((await call(w, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'wide' })).status).toBe(200);
    const moved = headOf(w);
    const mark = fake.writes.length;

    const r = await call(w, 'POST', changeRequestsPath(w, `/${crId}/merge`), {});
    expect(r).toMatchObject({ status: 409, body: { code: 'MERGE_CONFLICT', conflicts: ['kortix.yaml'] } });
    expect(headOf(w)).toBe(moved);
    expect(commitsSince(mark)).toEqual([]);
    const [cr] = await requestsOf(w);
    expect(cr!.status).toBe('open');
    expect(await heldFiles(crId)).toHaveLength(1);
  });

  test('a live merge claim: a second merge answers 409 CR_HELD_MERGE_BUSY, the session\'s next change 503 config_busy; nothing saved, the files kept', async () => {
    const { w, writers } = await served();
    const agent = as(w, writers.agentToken);
    const held = await call(agent, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    // A merge that runs right now holds the claim (as claimHeldMerge writes it).
    await db
      .update(changeRequests)
      .set({ metadata: sql`${changeRequests.metadata} || ${JSON.stringify({ held_merge: { token: 'synthetic', expires_at: new Date(Date.now() + 60_000).toISOString() } })}::jsonb` })
      .where(eq(changeRequests.crId, crId));
    const base = headOf(w);

    expect(await call(w, 'POST', changeRequestsPath(w, `/${crId}/merge`), {})).toMatchObject({ status: 409, body: { code: 'CR_HELD_MERGE_BUSY' } });
    expect(await call(agent, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' })).toMatchObject({ status: 503, body: { code: 'config_busy' } });
    expect(headOf(w)).toBe(base);
    const files = await heldFiles(crId);
    expect(files).toHaveLength(1);
    expect(files[0]!.content).toContain('default_agent: narrow');
    // The claim is internal: the read serves no held_merge key.
    const read = await call(w, 'GET', changeRequestsPath(w, `/${crId}`));
    expect((read.body.change_request as { metadata: Record<string, unknown> }).metadata.held_merge).toBeUndefined();
  });

  test('an agent session never merges a held change, also one that holds project.gitops.merge: 403 CR_HELD_NEEDS_PERSON, nothing saved', async () => {
    const { w, writers } = await served();
    // The session that holds the change, with a grant that lets it merge its own git change requests.
    const { bearer } = await agentSession(w, writers.ownerId, ['project.gitops.read', 'project.gitops.merge', 'project.agent.write']);
    const held = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(held.status).toBe(202);
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    const base = headOf(w);
    const r = await call(bearer, 'POST', changeRequestsPath(w, `/${crId}/merge`), {});
    expect(r).toMatchObject({ status: 403, body: { code: 'CR_HELD_NEEDS_PERSON' } });
    expect(headOf(w)).toBe(base);
    expect((await requestsOf(w))[0]!.status).toBe('open');
  });
});

describe('one held change per session', () => {
  test("a later change of the same session updates it: its files replace those paths, its removes join, the base stays the first, updated_at moves; the merge applies all of it", async () => {
    const { w, writers } = await served({}, { 'agents/old.md': 'synthetic old\n' });
    const agent = as(w, writers.agentToken);
    const first = headOf(w);
    const one = await call(agent, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(one.status).toBe(202);
    const { cr_id: crId, number } = one.body.change_request as { cr_id: string; number: number };
    const [before] = await requestsOf(w);

    // A person's write moves the head on a path the held change does not name.
    const project = (await loadProjectRow(w.projectId))!;
    const ownerWriter = async () => ({ actor: writers.owner, authType: 'supabase', sessionPrincipal: false });
    expect((await saveConfigChange(ownerWriter, project, { files: [{ path: 'agents/other.md', content: 'synthetic other\n' }], removes: [], base: first, message: 'synthetic: other' }, 'agents/other.md')).ok).toBe(true);
    const second = headOf(w);
    expect(second).not.toBe(first);

    // The same session again, over HTTP, on the new head: the same request.
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/worker/config`);
    const two = await call(agent, 'PUT', `/v1/projects/${w.projectId}/agents/worker/config`, { ...(read.body.block as object), connectors: 'none' });
    expect(two).toMatchObject({ status: 202, body: { held: true, change_request: { cr_id: crId, number } } });
    // And once more at the write door: a new file and a remove.
    const writer = async () => ({ actor: writers.agent, authType: 'pat', sessionPrincipal: true, agentGrant: { agent: 'worker', permissions: ['project.agent.write', 'project.file.write'], connectors: [], env: [], apps: [] }, sessionId: writers.sessionId });
    const three = await saveConfigChange(writer, project, { files: [{ path: 'agents/notes.md', content: 'synthetic notes\n' }], removes: ['agents/old.md'], base: second, message: 'synthetic: notes' }, 'agents/notes.md');
    expect(three).toMatchObject({ ok: false, held: true, status: 202, changeRequest: { crId, number } });

    const rows = await requestsOf(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
    expect((rows[0]!.metadata as { held_change: { base: string } }).held_change.base).toBe(first);
    const files = await heldFiles(crId);
    expect(files.map((f) => [f.path, f.content === null ? 'remove' : 'write'])).toEqual([
      ['agents/notes.md', 'write'],
      ['agents/old.md', 'remove'],
      ['kortix.yaml', 'write'],
    ]);
    // The second write replaced the first's kortix.yaml: the later read of the head names worker.
    expect(files.find((f) => f.path === 'kortix.yaml')!.content).toContain('default_agent: worker');

    const diff = await call(w, 'GET', changeRequestsPath(w, `/${crId}/diff`));
    expect(diff.body).toMatchObject({
      files: [
        { path: 'agents/notes.md', old_path: null, status: 'added', additions: 1, deletions: 0 },
        { path: 'agents/old.md', old_path: null, status: 'deleted', additions: 0, deletions: 1 },
        { path: 'kortix.yaml', old_path: null, status: 'modified' },
      ],
      files_changed: 3,
    });

    const merged = await call(w, 'POST', changeRequestsPath(w, `/${crId}/merge`), {});
    expect(merged.status).toBe(200);
    expect(fileAtHead(w, 'agents/notes.md')).toBe('synthetic notes\n');
    expect(fileAtHead(w, 'agents/old.md')).toBeNull();
    expect(fileAtHead(w, 'agents/other.md')).toBe('synthetic other\n');
    expect(merged.body).toMatchObject({ merge: { base_sha_before: second } });
  });
});

describe('the 7-day expiry', () => {
  test('flag change_request_lifecycle on: the tick closes an open held change after 7 idle days (fake clock), not after 6; its files are deleted', async () => {
    const { w, writers } = await served({ lifecycle: true });
    const held = await call(as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    const status = async () => (await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, crId)))[0]!.status;

    await runChangeRequestExpiryTick(new Date(Date.now() + 6 * DAY));
    expect(await status()).toBe('open');
    expect(await heldFiles(crId)).toHaveLength(1);

    await runChangeRequestExpiryTick(new Date(Date.now() + 8 * DAY));
    expect(await status()).toBe('closed');
    expect(await heldFiles(crId)).toEqual([]);
  });
});
