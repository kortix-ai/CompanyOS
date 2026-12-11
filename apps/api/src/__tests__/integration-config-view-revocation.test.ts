/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`):
 * a change of who reads the config reaches the running boxes of a workspace
 * in view mode (Drive-style Access Plan A5.2, PR7c).
 *
 * - An agent's config grant removed in Files (`DELETE /v1/drives/:id/access/:grantId`,
 *   204: the 409 `agent_view_follows_release` of T15 is gone): the desired
 *   release drops on every API process and every running session of the
 *   project converges (`notifyConfigViewChanged`). The session's descriptor
 *   carries a new `view.key` and no longer lists the file.
 * - A config grant of an agent that lapses (the expiry sweeper), and a role
 *   bound to an agent's service account: the same fan-out (T26).
 * - A save that adds an agent writes its grants before the notice of the new
 *   version (T36).
 * - A daemon without `config.view.v1` gets no `view`; its sandbox row records
 *   the view, and a box that holds files of another view is queued for a new
 *   box at its next idle (T31).
 * - Not view mode: no fan-out. A workspace with `path_access` off costs one
 *   read of its project row per notice; with the switch off on the platform,
 *   none.
 *
 * The fan-out's own convergence (`convergeSessionConfig`) and the box
 * replacement (`replaceRefusedRuntimeOnOpen`) are spied: this suite has no
 * box. Every id, name and file is synthetic.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { eq, sql } = await import('drizzle-orm');
const { projectSessions, roleAssignments, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { ensureProjectDrive } = await import('../drives/service');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const iam = await import('../iam/assignments');
const pathAccess = await import('../iam/path-access');
const { runGrantExpirySweepOnce } = await import('../iam/expiry-sweeper');
const { toggleEffectsSettled } = await import('../feature-flags/toggle-effects');
const triggers = await import('../projects/lib/config-convergence-triggers');
const turnStart = await import('../projects/lib/turn-start-convergence');
const convergence = await import('../projects/lib/session-config-convergence');
const purge = await import('../projects/lib/view-purge-restart');
const archiveStore = await import('../config-releases/store');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');

// The release archives go to memory: the real store resolves to AWS.
const routeStore = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());

const world = pathAccessSeedWorld('kortix-view-revocation-');
const { fx, operatorPut, workspaceAt, configRows, send } = world;

beforeAll(() => world.setup('integration-config-view-revocation'));
afterAll(async () => {
  await world.teardown();
  routeStore.mockRestore();
});

const NEW_DAEMON = ['agent-config.env-gz.v1', 'config.view.v1'];
const OLD_DAEMON = ['agent-config.env-gz.v1'];
const SKILL_FILE = 'skills/triage/SKILL.md';

let notices: Array<{ projectId: string; notice: string }>;
let invalidate: ReturnType<typeof spyOn>;
let converge: ReturnType<typeof spyOn>;
let scheduled: string[];

beforeEach(() => {
  notices = [];
  scheduled = [];
  triggers.__recordConfigViewNoticesForTests((projectId, notice) => notices.push({ projectId, notice }));
  invalidate = spyOn(turnStart, 'invalidateDesiredRelease');
  converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
  purge.__setViewPurgeReplacementSchedulerForTests((sandboxId) => scheduled.push(sandboxId));
});
afterEach(() => {
  triggers.__recordConfigViewNoticesForTests(null);
  invalidate.mockRestore();
  converge.mockRestore();
  purge.__setViewPurgeReplacementSchedulerForTests(null);
});

/** Wait for `check`, on the real event loop (the notice runs after the commit, on the next tick). */
async function until(label: string, check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/** A few ticks with nothing pending: long enough for a notice and its fan-out to run. */
async function quiet(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** A running session of `agent` on an active box, and its sandbox bearer. */
async function running(w: Workspace, agent: string) {
  const session = await fx.agentSession(w, w.owner, LISTS[agent] ?? [], agent);
  await db.update(projectSessions).set({ status: 'running' }).where(eq(projectSessions.sessionId, session.sessionId));
  return session;
}

/** The session's descriptor, as its daemon asks it with `capabilities`. */
async function descriptorOf(w: Workspace, session: { sessionId: string; bearer: Workspace }, capabilities: string[]) {
  const r = await call(session.bearer, 'POST', `/v1/projects/${w.projectId}/sessions/${session.sessionId}/config-release`, {
    accept: ['config-release-v3'],
    capabilities,
  });
  expect(r.status).toBe(200);
  const body = r.body as { release_id: string | null; files: Array<[string, string, string]> | null; view?: { key: string } };
  return { releaseId: body.release_id, paths: (body.files ?? []).map(([path]) => path), view: body.view, hasView: 'view' in body };
}

/** The config grant of `agent` on `path`, as the access listing shows it to the owner. */
async function agentGrantId(w: Workspace, path: string, agent: string): Promise<string> {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const r = await call(w, 'GET', `/v1/drives/${drive.driveId}/access?path=${encodeURIComponent(path)}`);
  const grants = (r.body as { grants: Array<{ grantId: string; path: string; label: string }> }).grants;
  return grants.find((g) => g.path === path && g.label === agent)!.grantId;
}

/** The sandbox row's metadata. */
async function boxMetadata(sandboxId: string): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sandboxId));
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

/** A seeded workspace in view mode; its switch's own notice and fan-out are done, and its fan-out window forgotten. */
async function viewMode(): Promise<Workspace> {
  const w = await workspaceAt('seeded');
  await toggleEffectsSettled();
  await quiet();
  triggers.__resetConvergenceTriggersForTests();
  notices = [];
  invalidate.mockClear();
  converge.mockClear();
  return w;
}

const convergedSessions = () => converge.mock.calls.map((args: unknown[]) => args[0] as string).sort();

describe('a config grant removed in Files reaches the running boxes (A5.2)', () => {
  test("an agent's read on /Skills removed: 204, the desired release drops, every running session converges, and its descriptor has a new view without the skill", async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const second = await running(w, 'drafter');
    const reader = await running(w, 'reader');
    const stopped = await fx.agentSession(w, w.owner, LISTS.drafter!, 'drafter');
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, stopped.sessionId));
    await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sandboxId, stopped.sessionId));

    const before = await descriptorOf(w, drafter, NEW_DAEMON);
    expect(before.view?.key).toMatch(/^[0-9a-f]{64}$/);
    expect(before.paths).toContain(SKILL_FILE);

    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const removed = await call(w, 'DELETE', `/v1/drives/${drive.driveId}/access/${await agentGrantId(w, '/Skills', 'drafter')}`);
    expect(removed.status).toBe(204);
    await until('the fan-out converged the 3 running sessions', () => converge.mock.calls.length >= 3);
    await quiet();

    expect(notices).toEqual([{ projectId: w.projectId, notice: 'view-mode' }]);
    expect(invalidate.mock.calls).toEqual([[w.projectId]]);
    expect(convergedSessions()).toEqual([drafter.sessionId, second.sessionId, reader.sessionId].sort());

    const after = await descriptorOf(w, drafter, NEW_DAEMON);
    expect(after.view?.key).toMatch(/^[0-9a-f]{64}$/);
    expect(after.view?.key).not.toBe(before.view?.key);
    expect(after.releaseId).not.toBe(before.releaseId);
    expect(after.paths).not.toContain(SKILL_FILE);
    expect((await configRows(w)).some((r) => r.who === 'agent:drafter' && r.path === '/Skills')).toBe(false);
  });

  test("a person's config grant shared and removed: no notice, no fan-out (AD12: a person's grant moves no view)", async () => {
    const w = await viewMode();
    await running(w, 'drafter');
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const access = `/v1/drives/${drive.driveId}/access`;
    // The owner is a person of the workspace: a share with them is a person's config grant.
    const shared = await call(w, 'PUT', access, { path: '/Skills/triage', principalType: 'user', principalId: w.owner, level: 'write' });
    expect(shared.status).toBe(200);
    expect((await call(w, 'DELETE', `${access}/${(shared.body as { grantId: string }).grantId}`)).status).toBe(204);
    await quiet();
    expect([notices, invalidate.mock.calls.length, converge.mock.calls.length]).toEqual([[], 0, 0]);
  });

  test('an agent shared a path: the same fan-out (a grant that widens a view moves it too)', async () => {
    const w = await viewMode();
    const reader = await running(w, 'reader');
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const shared = await call(w, 'PUT', `/v1/drives/${drive.driveId}/access`, { path: '/Skills/triage', principalType: 'agent', principalId: 'reader', level: 'read' });
    expect(shared.status).toBe(200);
    await until('the fan-out converged the reader session', () => converge.mock.calls.length >= 1);
    expect([notices, convergedSessions()]).toEqual([[{ projectId: w.projectId, notice: 'view-mode' }], [reader.sessionId]]);
  });
});

describe('a lapse or a role change moves an agent view too (T26)', () => {
  test("a config grant of an agent that lapses: the sweep's notice converges every running session", async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const before = await descriptorOf(w, drafter, NEW_DAEMON);
    const grantId = await agentGrantId(w, '/Skills', 'drafter');
    await db
      .update(roleAssignments)
      .set({ expiresAt: sql`now() - interval '1 minute'`, updatedAt: sql`now() - interval '2 minutes'` })
      .where(eq(roleAssignments.assignmentId, grantId));
    await runGrantExpirySweepOnce();
    await until('the sweep fan-out converged the drafter session', () => converge.mock.calls.length >= 1);
    expect([notices, invalidate.mock.calls, convergedSessions()]).toEqual([
      [{ projectId: w.projectId, notice: 'view-mode' }],
      [[w.projectId]],
      [drafter.sessionId],
    ]);
    const after = await descriptorOf(w, drafter, NEW_DAEMON);
    expect(after.view?.key).not.toBe(before.view?.key);
    expect(after.paths).not.toContain(SKILL_FILE);
  });

  test("a role bound to an agent's service account and revoked: one notice per write, each a fan-out", async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
    const bound = await iam.assignRole(iam.SYSTEM_ACTOR, w.accountId, {
      principal: { type: 'service_account', id: serviceAccountId },
      roleKey: 'member',
      scope: { type: 'project', id: w.projectId },
    });
    await until('the role write converged the drafter session', () => converge.mock.calls.length >= 1);
    triggers.__resetConvergenceTriggersForTests();
    await iam.revokeAssignment(iam.SYSTEM_ACTOR, w.accountId, bound.assignmentId, { skipWriterAuthz: true });
    await until('the revoke converged the drafter session', () => converge.mock.calls.length >= 2);
    expect([notices.map((n) => n.notice), convergedSessions()]).toEqual([['view-mode', 'view-mode'], [drafter.sessionId, drafter.sessionId]]);
  });
});

describe('a save that adds an agent writes its grants before the notice of the version (T36)', () => {
  test('new-agent by writer: every grant of the new agent and its creator is written before notifyConfigVersionSaved', async () => {
    const w = await viewMode();
    const events: string[] = [];
    const setGrant = pathAccess.setConfigGrant;
    const grants = spyOn(pathAccess, 'setConfigGrant').mockImplementation(async (input) => {
      events.push(`grant ${input.path}`);
      return setGrant(input);
    });
    const saved = spyOn(triggers, 'notifyConfigVersionSaved').mockImplementation(() => {
      events.push('notice');
    });
    try {
      const answer = await send(w, 'writer', 'new-agent');
      expect(answer.status).toBe(200);
      expect(events.filter((e) => e.startsWith('grant /Agents/writer-new.yaml')).length).toBeGreaterThan(0);
      expect(events.at(-1)).toBe('notice');
      expect(events.filter((e) => e === 'notice')).toHaveLength(1);
    } finally {
      grants.mockRestore();
      saved.mockRestore();
    }
  });
});

describe('a daemon without config.view.v1 (T31)', () => {
  test('no `view` in its answer; its first view is recorded; a new view queues a new box, once logged, every request scheduled', async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const first = await descriptorOf(w, drafter, OLD_DAEMON);
    expect(first.hasView).toBe(false);
    const stamped = await boxMetadata(drafter.sessionId);
    expect(stamped[purge.SERVED_VIEW_KEY]).toMatch(/^[0-9a-f]{64}$/);
    expect(stamped[purge.VIEW_RESTART_QUEUED_AT]).toBeUndefined();
    expect(scheduled).toEqual([]);
    // The same view again: nothing written, nothing queued.
    await descriptorOf(w, drafter, OLD_DAEMON);
    expect(scheduled).toEqual([]);

    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    expect((await call(w, 'DELETE', `/v1/drives/${drive.driveId}/access/${await agentGrantId(w, '/Skills', 'drafter')}`)).status).toBe(204);
    const narrower = await descriptorOf(w, drafter, OLD_DAEMON);
    expect(narrower.hasView).toBe(false);
    expect(narrower.paths).not.toContain(SKILL_FILE);
    const queued = await boxMetadata(drafter.sessionId);
    expect(typeof queued[purge.VIEW_RESTART_QUEUED_AT]).toBe('string');
    expect(queued[purge.SERVED_VIEW_KEY]).toMatch(/^[0-9a-f]{64}$/);
    expect(queued[purge.SERVED_VIEW_KEY]).not.toBe(stamped[purge.SERVED_VIEW_KEY]);
    expect(scheduled).toEqual([drafter.sessionId]);
    // A later request while queued schedules another try; the queue mark stays the first one.
    await descriptorOf(w, drafter, OLD_DAEMON);
    expect(scheduled).toEqual([drafter.sessionId, drafter.sessionId]);
    expect((await boxMetadata(drafter.sessionId))[purge.VIEW_RESTART_QUEUED_AT]).toBe(queued[purge.VIEW_RESTART_QUEUED_AT]);

    // The new daemon of the same box gets the view and writes nothing.
    const current = await descriptorOf(w, drafter, NEW_DAEMON);
    expect(current.view?.key).toBe(queued[purge.SERVED_VIEW_KEY] as string);
  });

  test('a box created before the seed holds releases of the whole tree: its first view request queues a new box', async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    await db.update(sessionSandboxes).set({ createdAt: new Date('2026-01-01T00:00:00.000Z') }).where(eq(sessionSandboxes.sandboxId, drafter.sessionId));
    await descriptorOf(w, drafter, OLD_DAEMON);
    expect(typeof (await boxMetadata(drafter.sessionId))[purge.VIEW_RESTART_QUEUED_AT]).toBe('string');
    expect(scheduled).toEqual([drafter.sessionId]);
  });

  test('the replacement: busy while a turn holds the box; replaced when idle; never a box with nothing queued', async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const replaced: Array<{ sessionId: string; userId: string; sandboxId: string }> = [];
    const deps = {
      replace: async (input: { session: { sessionId: string }; box: { sandboxId: string }; userId: string }) => {
        replaced.push({ sessionId: input.session.sessionId, userId: input.userId, sandboxId: input.box.sandboxId });
        return 'provisioning';
      },
    };
    expect(await purge.replaceBoxForViewPurge(drafter.sessionId, deps as never)).toBe('not-queued');
    await db.update(sessionSandboxes).set({ createdAt: new Date('2026-01-01T00:00:00.000Z') }).where(eq(sessionSandboxes.sandboxId, drafter.sessionId));
    await descriptorOf(w, drafter, OLD_DAEMON);
    const turn = { activeTurns: { 'turn-synthetic': { token: 'turn-synthetic', state: 'active', runtimeSessionId: 'rt-synthetic' } } };
    await db
      .update(sessionSandboxes)
      .set({ metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify(turn)}::jsonb` })
      .where(eq(sessionSandboxes.sandboxId, drafter.sessionId));
    expect(await purge.replaceBoxForViewPurge(drafter.sessionId, deps as never)).toBe('busy');
    await db
      .update(sessionSandboxes)
      .set({ metadata: sql`${sessionSandboxes.metadata} - 'activeTurns'` })
      .where(eq(sessionSandboxes.sandboxId, drafter.sessionId));
    expect(await purge.replaceBoxForViewPurge(drafter.sessionId, deps as never)).toBe('replaced');
    expect(replaced).toEqual([{ sessionId: drafter.sessionId, userId: w.owner, sandboxId: drafter.sessionId }]);
  });

  test('the decision, pure: current, stamp, restart', () => {
    const seededAt = new Date('2026-12-10T00:00:00.000Z');
    const key = 'a'.repeat(64);
    const at = (iso: string) => new Date(iso);
    expect(purge.oldDaemonViewDecision({ served: key, key, queued: false, boxCreatedAt: at('2026-12-01T00:00:00.000Z'), seededAt })).toBe('current');
    expect(purge.oldDaemonViewDecision({ served: null, key, queued: false, boxCreatedAt: at('2026-12-11T00:00:00.000Z'), seededAt })).toBe('stamp');
    expect(purge.oldDaemonViewDecision({ served: null, key, queued: false, boxCreatedAt: at('2026-12-09T00:00:00.000Z'), seededAt })).toBe('restart');
    expect(purge.oldDaemonViewDecision({ served: 'b'.repeat(64), key, queued: false, boxCreatedAt: at('2026-12-11T00:00:00.000Z'), seededAt })).toBe('restart');
    expect(purge.oldDaemonViewDecision({ served: key, key, queued: true, boxCreatedAt: at('2026-12-11T00:00:00.000Z'), seededAt })).toBe('restart');
  });
});

describe('not view mode: no fan-out', () => {
  test("path_access off (never seeded): a role of an agent written and revoked: one read of the project row per notice, nothing else; the descriptor has no view and writes nothing", async () => {
    const w = await workspaceAt('off');
    await toggleEffectsSettled();
    const drafter = await running(w, 'drafter');
    triggers.__resetConvergenceTriggersForTests();
    const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
    const bound = await iam.assignRole(iam.SYSTEM_ACTOR, w.accountId, {
      principal: { type: 'service_account', id: serviceAccountId },
      roleKey: 'member',
      scope: { type: 'project', id: w.projectId },
    });
    await until('the notice of the role write', () => notices.length >= 1);
    await iam.revokeAssignment(iam.SYSTEM_ACTOR, w.accountId, bound.assignmentId, { skipWriterAuthz: true });
    await until('the notice of the revoke', () => notices.length >= 2);
    await quiet();
    expect([notices.map((n) => n.notice), invalidate.mock.calls.length, converge.mock.calls.length]).toEqual([['not-view-mode', 'not-view-mode'], 0, 0]);
    const answer = await descriptorOf(w, drafter, OLD_DAEMON);
    expect(answer.hasView).toBe(false);
    expect(await boxMetadata(drafter.sessionId)).not.toHaveProperty(purge.SERVED_VIEW_KEY);
    expect((await descriptorOf(w, drafter, NEW_DAEMON)).hasView).toBe(false);
  });

  test('a seeded workspace switched off: the switch fans out once; a config grant kept in line after it moves no box', async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    await toggleEffectsSettled();
    await until('the switch converged the drafter session', () => converge.mock.calls.length >= 1);
    expect(notices).toEqual([{ projectId: w.projectId, notice: 'switched' }]);
    triggers.__resetConvergenceTriggersForTests();
    const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
    await pathAccess.withConfigGrantLock(w.projectId, () =>
      pathAccess.setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: '/Skills/triage', principal: { type: 'agent', id: serviceAccountId }, level: 'read', source: 'system', grantedBy: null }),
    );
    await until('the notice of the grant', () => notices.length >= 2);
    await quiet();
    expect([notices.map((n) => n.notice), convergedSessions()]).toEqual([['switched', 'not-view-mode'], [drafter.sessionId]]);
    expect((await descriptorOf(w, drafter, NEW_DAEMON)).hasView).toBe(false);
  });

  test('KORTIX_PATH_ACCESS=off on the platform: the notice reads nothing', async () => {
    const w = await viewMode();
    await running(w, 'drafter');
    const saved = config.KORTIX_PATH_ACCESS;
    config.KORTIX_PATH_ACCESS = 'off';
    try {
      const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
      await iam.assignRole(iam.SYSTEM_ACTOR, w.accountId, {
        principal: { type: 'service_account', id: serviceAccountId },
        roleKey: 'member',
        scope: { type: 'project', id: w.projectId },
      });
      await until('the notice of the role write', () => notices.length >= 1);
      await quiet();
      expect([notices.map((n) => n.notice), converge.mock.calls.length]).toEqual([['not-possible'], 0]);
    } finally {
      config.KORTIX_PATH_ACCESS = saved;
    }
  });
});
