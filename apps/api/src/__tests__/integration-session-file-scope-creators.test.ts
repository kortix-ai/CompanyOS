/**
 * Integration test (real local DB): every session creator gets one file scope
 * rule (Drive-style Access Plan A5.5, decision AD25). The shared create
 * (`projects/session-lifecycle` `createSession`, which every creator calls)
 * resolves it, so:
 *
 *   (a) a chat narrowed to some of its person's files starts a goal: the
 *       goal's owner, verifier and successor sessions see at most the chat's
 *       files, also when the reconciler finishes the owner create later;
 *   (b) a session's own child (`callerSessionId`: what the sessions route
 *       passes for a session credential) sees at most its parent's files;
 *   (c) a session with no calling session (a scheduled trigger run, a goal a
 *       person made) gets the person's saved default for the agent.
 *
 * Only `createProjectSession` (the box create) is stubbed: it records what it
 * was asked and writes the session row. The goal service, the lifecycle
 * create, the trigger fire and every query are real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { accountMembers, accounts, projectGoals, projectSessions, projects, sessionLifecycleCommands } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { insertIntoView } from './helpers/compat-views';

const { config } = await import('../config');
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';
const { db } = await import('../shared/db');

interface Created {
  sessionId: string;
  metadata: Record<string, unknown>;
  body: Record<string, unknown>;
  callerSessionId: string | null;
}
/** Every box create the shared layer asked for, in order. */
const created: Created[] = [];
/** The next N box creates fail (a provider outage). */
let failCreates = 0;

const realSessions = await import('../projects/lib/sessions');
mock.module('../projects/lib/sessions', () => ({
  ...realSessions,
  createProjectSession: async (input: {
    project: { projectId: string; accountId: string };
    userId: string;
    body: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    callerSessionId?: string | null;
  }) => {
    if (failCreates > 0) {
      failCreates -= 1;
      return { error: { status: 503, body: { error: 'stubbed: the box did not start' } } };
    }
    const sessionId = typeof input.body.session_id === 'string' ? input.body.session_id : crypto.randomUUID();
    const metadata = { ...(input.metadata ?? {}) };
    created.push({ sessionId, metadata, body: { ...input.body }, callerSessionId: input.callerSessionId ?? null });
    const [row] = await db
      .insert(projectSessions)
      .values({
        sessionId,
        accountId: input.project.accountId,
        projectId: input.project.projectId,
        branchName: sessionId,
        createdBy: input.userId,
        agentName: String(input.body.agent_name ?? 'kortix'),
        visibility: 'private',
        // Running, not queued: the stubbed boxes never hold the project at its provisioning limit.
        status: 'running',
        metadata,
      })
      .returning();
    return { row };
  },
}));

const { __setManagedLineupForTest } = await import('../llm-gateway/models/managed-models');
const { TEST_MANAGED_LINEUP } = await import('./fixtures/managed-lineup');
__setManagedLineupForTest(TEST_MANAGED_LINEUP);
const { setVolumeOpsForTests } = await import('../memory/volume-ops');
const { FakeVolume } = await import('./helpers/memory-fake-volume');
const { ensureProjectDrive } = await import('../drives/service');
const { writeAgentFileDefault } = await import('../drives/own-file-defaults');
const { fileScopeMetadata } = await import('../drives/own-files');
const { setGoalEffectsForTests } = await import('../projects/goals/effects');
const goals = await import('../projects/goals/service');
const { runGoalReconcilerTick } = await import('../projects/goals/reconcile');
const { getGoal } = await import('../projects/goals/store');
const { createSession } = await import('../projects/session-lifecycle');
const { fireGitTrigger } = await import('../projects/lib/trigger-fire');
type GoalActor = import('../projects/goals/rules').GoalActor;
type ProjectRow = import('../projects/lib/serializers').ProjectRow;

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const ANA = crypto.randomUUID();
/** Ana's chat, narrowed to `a.md` of her folder. */
const CHAT = crypto.randomUUID();
const volume = new FakeVolume();

let project: ProjectRow;
const ON = { experimental: { goals: true, reminders: true, config_volume: true, path_access: true } };
const OFF = { experimental: { goals: true, reminders: true, config_volume: true } };
const ana: GoalActor = { kind: 'user', userId: ANA, isAdmin: false };
const asSession = (sessionId: string): GoalActor => ({ kind: 'session', sessionId, userId: ANA });
const ctx = (actor: GoalActor, row: ProjectRow = project) => ({ project: row, actor });
const NARROWED = { paths: ['a.md'], from: 'parent' };
const DEFAULT = { paths: ['b.md'], from: 'default' };

function createdFor(sessionId: string | null | undefined): Created {
  const hit = created.find((c) => c.sessionId === sessionId);
  if (!hit) throw new Error(`no box create recorded for ${sessionId}`);
  return hit;
}

async function chatGoal(actor: GoalActor = asSession(CHAT), row: ProjectRow = project) {
  return goals.createGoal(ctx(actor, row), {
    goal_id: crypto.randomUUID(),
    brief: `Publish the synthetic report ${crypto.randomUUID().slice(0, 6)}\nFrom the chat.`,
    criteria: ['The report is published'],
    agent: 'kortix',
  });
}

async function reconcileAll() {
  let cursor: string | null = null;
  do {
    cursor = (await runGoalReconcilerTick(cursor)).cursor;
  } while (cursor);
}

beforeAll(async () => {
  setVolumeOpsForTests(volume);
  await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role, raw_user_meta_data) VALUES (${ANA}::uuid, ${`scope-ana-${ANA.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', ${JSON.stringify({ full_name: 'Ana Lima' })}::jsonb)`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'scope-creators' });
  await insertIntoView(db, accountMembers, { userId: ANA, accountId: ACCOUNT, accountRole: 'owner' });
  [project] = await db
    .insert(projects)
    .values({ projectId: PROJECT, accountId: ACCOUNT, name: 'scope-creators', repoUrl: 'https://example.test/scope.git', metadata: ON })
    .returning();
  await ensureProjectDrive(ACCOUNT, PROJECT);
  // The live session create stays; the prompt and the abort are recorded nowhere.
  setGoalEffectsForTests({ queuePrompt: async () => true, abortTurn: async () => {} });
  await writeAgentFileDefault(PROJECT, ANA, 'kortix', ['b.md']);
  await db.insert(projectSessions).values({
    sessionId: CHAT,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: CHAT,
    createdBy: ANA,
    agentName: 'kortix',
    visibility: 'private',
    metadata: { file_scope: fileScopeMetadata(['a.md'], 'session') },
  });
});

afterAll(async () => {
  setVolumeOpsForTests(null);
  setGoalEffectsForTests(null);
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${ANA}::uuid`);
});

beforeEach(() => {
  created.length = 0;
  failCreates = 0;
});

describe('(a) a goal a narrowed chat starts', () => {
  test("its owner session sees at most the chat's files, not the person's saved default, and is no child of the chat", async () => {
    const goal = await chatGoal();
    const owner = createdFor(goal.ownerSessionId);
    expect(owner.metadata.file_scope).toEqual(NARROWED);
    expect(owner.callerSessionId).toBeNull();
    expect(owner.body.file_scope).toBeUndefined();
  });

  test("its verifier, asked for by the owner session, sees at most the owner's files", async () => {
    const goal = await chatGoal();
    const owner = asSession(goal.ownerSessionId!);
    const active = await goals.activateGoal(ctx(owner), goal.goalId, { revision: goal.revision, reason: 'criteria are checkable' });
    volume.put(`${goal.folder}/evidence/report.md`, 'the report');
    const reported = await goals.reportProgress(ctx(owner), goal.goalId, {
      revision: active.revision,
      criteria: [{ id: 'c1', reported_met: true, evidence: 'evidence/report.md' }],
    });
    const verifying = await goals.requestVerification(ctx(owner), goal.goalId, { revision: reported.revision });
    const verifier = createdFor(verifying.verifierSessionId);
    expect(verifier.metadata.file_scope).toEqual(NARROWED);
    expect(verifier.callerSessionId).toBeNull();
  });

  test('its successor on a handover is the old owner’s child and sees at most its files', async () => {
    const goal = await chatGoal();
    const owner = asSession(goal.ownerSessionId!);
    const active = await goals.activateGoal(ctx(owner), goal.goalId, { revision: goal.revision, reason: 'criteria are checkable' });
    const handed = await goals.handoverGoal(ctx(owner), goal.goalId, { revision: active.revision, note: 'Synthetic handover note.' });
    const successor = createdFor(handed.ownerSessionId);
    expect(successor.metadata.file_scope).toEqual(NARROWED);
    expect(successor.callerSessionId).toBe(goal.ownerSessionId);
  });

  test('the reconciler finishes an owner create that failed and still cuts it to the chat’s files', async () => {
    failCreates = 1;
    const goal = await chatGoal();
    expect(goal.blockedReason).toBe('setup');
    expect(created.length).toBe(0);
    await db.update(projectGoals).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(projectGoals.goalId, goal.goalId));
    await reconcileAll();
    expect((await getGoal(PROJECT, goal.goalId))!.blockedReason).toBeNull();
    expect(createdFor(goal.ownerSessionId).metadata.file_scope).toEqual(NARROWED);
  });

  test('a goal the person makes, with no chat, gets her saved default for the agent', async () => {
    const goal = await chatGoal(ana);
    expect(createdFor(goal.ownerSessionId).metadata.file_scope).toEqual(DEFAULT);
  });
});

describe('(b) a session’s own child', () => {
  const child = (body: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    createSession({
      source: 'ui',
      project,
      userId: ANA,
      requestingPrincipalType: 'human',
      body: { agent_name: 'kortix', ...body },
      inSession: true,
      callerSessionId: CHAT,
      ...extra,
    });

  test('a list that reaches past the parent is cut to it; null and nothing both give the parent’s files', async () => {
    const wider = await child({ file_scope: ['a.md', 'c.md'] });
    expect(wider.status).toBe('created');
    expect(createdFor(wider.sessionId).metadata.file_scope).toEqual({ paths: ['a.md'], from: 'session' });
    expect(createdFor(wider.sessionId).body.file_scope).toBeUndefined();
    const whole = await child({ file_scope: null });
    expect(createdFor(whole.sessionId).metadata.file_scope).toEqual(NARROWED);
    const none = await child({});
    expect(createdFor(none.sessionId).metadata.file_scope).toEqual(NARROWED);
  });

  test('a queued create stores the cut scope in its command, so the drain creates what was decided', async () => {
    const queued = await child({ file_scope: ['a.md', 'c.md'] }, { queuePolicy: 'always' });
    expect(queued.status).toBe('queued');
    const [row] = await db.select({ payload: sessionLifecycleCommands.payload }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, queued.commandId!));
    const payload = row!.payload as { body: Record<string, unknown>; metadata?: Record<string, unknown> };
    expect(payload.metadata?.file_scope).toEqual({ paths: ['a.md'], from: 'session' });
    expect(payload.body.file_scope).toBeUndefined();
    expect(created.length).toBe(0);
  });

  test('a path outside the folder → 400 invalid_file_scope, and no box create', async () => {
    const refused = await child({ file_scope: ['../other.md'] });
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatchObject({ status: 400, body: { code: 'invalid_file_scope' } });
    expect(created.length).toBe(0);
  });
});

describe('a creator that names the calling session without making a child (chat post, build fix, eval)', () => {
  const asked = (fileScopeFromSessionId: string) =>
    createSession({
      source: 'system:chat-post',
      project,
      userId: ANA,
      requestingPrincipalType: 'human',
      body: { agent_name: 'kortix' },
      inSession: false,
      callerSessionId: null,
      fileScopeFromSessionId,
    } as Parameters<typeof createSession>[0]);

  test('sees at most that session’s files and gets no parent', async () => {
    const result = await asked(CHAT);
    const made = createdFor(result.sessionId);
    expect(made.metadata.file_scope).toEqual(NARROWED);
    expect(made.callerSessionId).toBeNull();
  });

  test('a calling session that no longer exists leaves only the memory folder', async () => {
    const result = await asked(crypto.randomUUID());
    expect(createdFor(result.sessionId).metadata.file_scope).toEqual({ paths: [], from: 'parent' });
  });
});

describe('(c) a session with no calling session', () => {
  test('a scheduled trigger run gets the saved default of the person it runs as', async () => {
    const result = await fireGitTrigger({
      spec: {
        slug: `scope-${crypto.randomUUID().slice(0, 6)}`,
        path: 'kortix.yaml#triggers.scope',
        name: 'Synthetic scope trigger',
        type: 'cron',
        agent: 'kortix',
        model: null,
        enabled: true,
        promptTemplate: 'Run it.',
        cron: '0 * * * * *',
        runAt: null,
        timezone: 'UTC',
        secretEnv: null,
        sessionMode: 'fresh',
        pinnedSessionId: null,
        sessionKey: null,
        filter: null,
      } as never,
      project,
      payload: {},
      renderedPrompt: 'Run it.',
      source: 'cron',
    });
    expect(result).toMatchObject({ status: 'fired' });
    expect(created.length).toBe(1);
    expect(created[0]!.metadata.file_scope).toEqual(DEFAULT);
  });
});

describe('path_access off: every creator runs as before', () => {
  test('a narrowed chat’s goal stores no scope on its owner and no source on the goal; file_scope null changes nothing, a list → 400', async () => {
    const off = { ...project, metadata: OFF } as ProjectRow;
    const goal = await chatGoal(asSession(CHAT), off);
    expect(createdFor(goal.ownerSessionId).metadata.file_scope).toBeUndefined();
    expect(Object.keys((await getGoal(PROJECT, goal.goalId))!.setup)).not.toContain('file_scope_from');
    const base = { source: 'ui' as const, project: off, userId: ANA, requestingPrincipalType: 'human' as const, inSession: true, callerSessionId: CHAT };
    const plain = await createSession({ ...base, body: { agent_name: 'kortix', file_scope: null } });
    expect(createdFor(plain.sessionId).metadata.file_scope).toBeUndefined();
    expect(createdFor(plain.sessionId).body.file_scope).toBeUndefined();
    const listed = await createSession({ ...base, body: { agent_name: 'kortix', file_scope: ['a.md'] } });
    expect(listed.error).toMatchObject({ status: 400, body: { code: 'file_scope_unavailable' } });
  });
});
