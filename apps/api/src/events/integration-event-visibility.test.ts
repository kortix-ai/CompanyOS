/**
 * Integration test (real PostgreSQL): who may read a workspace event, and who
 * may react to it.
 *
 * An event with no audience is public; otherwise a reader needs one of its
 * grants: a session's events read as the session (private, restricted,
 * project), a channel message as the session its thread landed in (no session:
 * nobody), a trigger source's payload as its handler runs. A handler reads as
 * its owner; a kortix.yaml handler as any member. An emitter may not start,
 * through a handler, an agent it may not run. Custom emits stop at the daily
 * quota; old weekly partitions leave by retention. Session creation is
 * stubbed; every query is real.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, chatThreads, projectSessionGrants, projectSessions, projectTriggerExecutions, projectTriggerRuntime, projects, workspaceEventHeads } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { insertIntoView } from '../__tests__/helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import type { ProjectRow } from '../projects/lib/serializers';

const realSessions = await import('../projects/lib/sessions');
const { __setManagedLineupForTest } = await import('../llm-gateway/models/managed-models');
const { TEST_MANAGED_LINEUP } = await import('../__tests__/fixtures/managed-lineup');
__setManagedLineupForTest(TEST_MANAGED_LINEUP);
mock.module('../projects/lib/sessions', () => ({
  ...realSessions,
  createProjectSession: async () => ({ error: { status: 409, body: { error: 'stubbed create', code: 'stubbed_create' } } }),
}));

const { emitOne } = await import('../projects/events/emit');
const { appendEvents, eventTypeCounts, EventQuotaError, EVENT_EMIT_DAILY_MAX, dropOldEventPartitions, ensureEventPartitions, getEvent } = await import('./log');
const { sessionAudience, RUNS_AUDIENCE } = await import('../projects/events/producers');
const { visibleEvents, handlerMayRead } = await import('../projects/events/visibility');
const { runHandlersNow } = await import('../projects/lib/trigger-execution-run');

const ANA = crypto.randomUUID();
const BEN = crypto.randomUUID();
let seeded: SeededProject;
let project: ProjectRow;
const ids = { shared: crypto.randomUUID(), anaPrivate: crypto.randomUUID(), restricted: crypto.randomUUID() };

const reader = (userId: string) => ({ loaded: { row: project, userId }, binding: null });
const read = async (userId: string, eventIds: string[]) =>
  (await visibleEvents(reader(userId), (await Promise.all(eventIds.map((id) => getEvent(seeded.project_id, id, 'all')))).filter((e) => e !== null))).map((e) => e.id);

function logSpec(slug: string, types: string[], extra: Record<string, unknown> = {}) {
  return {
    slug, path: '', name: slug, type: 'log', agent: 'default', model: null, enabled: true,
    promptTemplate: 'Handle {{ event.type }}', cron: null, runAt: null, timezone: 'UTC', secretEnv: null,
    sessionMode: 'fresh', pinnedSessionId: null, sessionKey: null, filter: null,
    log: { types, source: null, subject: null }, ...extra,
  };
}

beforeAll(async () => {
  seeded = await seedProject('event-visibility');
  [project] = (await db.select().from(projects).where(eq(projects.projectId, seeded.project_id))) as ProjectRow[];
  const user = (id: string) => sql`(${id}::uuid, ${`evtvis-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`;
  await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ${sql.join([ANA, BEN].map(user), sql`, `)}`);
  await insertIntoView(db, accountMembers, [
    { userId: ANA, accountId: seeded.account_id, accountRole: 'member' },
    { userId: BEN, accountId: seeded.account_id, accountRole: 'member' },
  ]);
  const base = { accountId: seeded.account_id, projectId: seeded.project_id, createdBy: ANA, origin: 'user', agentName: 'kortix', metadata: { source: 'ui' } };
  await db.insert(projectSessions).values([
    { ...base, sessionId: ids.shared, branchName: ids.shared, visibility: 'project' as const },
    { ...base, sessionId: ids.anaPrivate, branchName: ids.anaPrivate, visibility: 'private' as const },
    { ...base, sessionId: ids.restricted, branchName: ids.restricted, visibility: 'restricted' as const },
  ] as never);
  await db.insert(projectSessionGrants).values({ sessionId: ids.restricted, principalType: 'member', principalId: BEN });
}, 30_000);

afterAll(async () => {
  if (seeded) await removeSeeded([seeded]);
});

describe('who reads an event', () => {
  test("a session's message reads as the session: shared by all, restricted by its grantees, private by its owner", async () => {
    const message = async (sessionId: string, visibility: 'project' | 'private' | 'restricted') =>
      (await emitOne(seeded.project_id, { type: 'session.message.received', source: `person:${ANA}`, subject: sessionId, data: { text: 'hello' }, audience: sessionAudience({ sessionId, visibility }) })).event.id;
    const shared = await message(ids.shared, 'project');
    const restricted = await message(ids.restricted, 'restricted');
    const anaOnly = await message(ids.anaPrivate, 'private');
    expect(await read(ANA, [shared, restricted, anaOnly])).toEqual([shared, restricted, anaOnly]);
    expect(await read(BEN, [shared, restricted, anaOnly])).toEqual([shared, restricted]);
  });

  test('a channel message reads as the session its thread landed in; a thread no session holds reads for nobody', async () => {
    await db.insert(chatThreads).values({ projectId: seeded.project_id, platform: 'slack', platformTeamId: 'T1', threadId: 'D1:1700000000.1', sessionId: ids.anaPrivate });
    const dm = (await emitOne(seeded.project_id, { type: 'slack.message.received', source: 'slack:T1', subject: 'slack:T1:D1:1700000000.1', data: { text: 'my salary' }, audience: ['thread:slack:T1:D1:1700000000.1'] })).event.id;
    const orphan = (await emitOne(seeded.project_id, { type: 'slack.message.received', source: 'slack:T1', subject: 'slack:T1:C9:1', data: { text: 'lost' }, audience: ['thread:slack:T1:C9:1'] })).event.id;
    expect(await read(ANA, [dm, orphan])).toEqual([dm]);
    expect(await read(BEN, [dm, orphan])).toEqual([]);
  });

  test("a webhook body reads as its runs: public while no run has a session, then only for who may open the run's session", async () => {
    const hook = (await emitOne(seeded.project_id, { type: 'webhook.received', source: 'trigger:hook', subject: 'hook', data: { body: { card: '4242' } }, audience: RUNS_AUDIENCE })).event.id;
    expect(await read(BEN, [hook])).toEqual([hook]);
    await db.insert(projectTriggerExecutions).values({
      projectId: seeded.project_id, slug: 'hook', scheduleRevision: `webhook:${hook}`, scheduledFor: new Date(), source: 'webhook',
      status: 'succeeded', spec: {}, payload: {}, eventId: hook, sessionId: ids.anaPrivate,
    });
    expect(await read(BEN, [hook])).toEqual([]);
    expect(await read(ANA, [hook])).toEqual([hook]);
  });

  test("a reader's type counts never name a type only private events have", async () => {
    await emitOne(seeded.project_id, { type: 'secret.only.private', source: 'test', audience: [`session:${ids.anaPrivate}`] });
    const since = new Date(Date.now() - 3_600_000);
    expect((await eventTypeCounts(seeded.project_id, since, undefined, [`user:${BEN}`])).some((row) => row.type === 'secret.only.private')).toBe(false);
  });
});

describe('who reacts to an event', () => {
  test('a handler reads as its owner; a kortix.yaml handler as any member; a handler that wakes a session reads its own events', async () => {
    const event = (await emitOne(seeded.project_id, { type: 'session.turn.completed', source: 'test', subject: ids.anaPrivate, audience: [`session:${ids.anaPrivate}`] })).event.event!;
    const hookEvent = (await emitOne(seeded.project_id, { type: 'webhook.received', source: 'trigger:x', audience: RUNS_AUDIENCE })).event.event!;
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: null, event })).toBe(false);
    expect(await handlerMayRead({ project, ownerUserId: BEN, pinnedSessionId: null, event })).toBe(false);
    expect(await handlerMayRead({ project, ownerUserId: ANA, pinnedSessionId: null, event })).toBe(true);
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: ids.anaPrivate, event })).toBe(true);
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: null, event: hookEvent })).toBe(true);
  });

  test("a kortix.yaml handler that matches another member's private event records why it did not run", async () => {
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'watch-turns', triggerType: 'log', enabled: true, scheduleRevision: 'w'.repeat(64),
      scheduleSpec: logSpec('watch-turns', ['private.turn.*']),
    });
    const emitted = await emitOne(seeded.project_id, { type: 'private.turn.done', source: 'test', subject: ids.anaPrivate, audience: [`session:${ids.anaPrivate}`] });
    const [run] = await runHandlersNow(emitted.runs);
    expect(run).toMatchObject({ outcome: 'skipped' });
    expect(run!.reason).toContain('is private');
  });

  test('an emitter may not start, through a handler, an agent it may not run', async () => {
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'deploys', triggerType: 'log', enabled: true, scheduleRevision: 'd'.repeat(64),
      scheduleSpec: logSpec('deploys', ['ops.deploy.*'], { agent: 'ops' }),
    });
    const { emit } = await import('../projects/events/emit');
    const [refused] = await emit(seeded.project_id, [{ event: { type: 'ops.deploy.requested', source: `person:${BEN}` } }], {
      authorizeRun: async (spec) => (spec.agent === 'ops' ? 'the emitter may not run the ops agent' : null),
    });
    expect(refused!.runs.map((run) => [run.slug, run.status, run.lastError])).toEqual([['deploys', 'skipped', 'the emitter may not run the ops agent']]);
  });
});

describe('bounds', () => {
  test("custom emits stop at the workspace's daily quota and start again the next UTC day", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await db.insert(workspaceEventHeads).values({ projectId: seeded.project_id, position: 0 }).onConflictDoNothing();
    await db.update(workspaceEventHeads).set({ emitDay: today, emitCount: EVENT_EMIT_DAILY_MAX, emitBytes: 0 }).where(eq(workspaceEventHeads.projectId, seeded.project_id));
    let refused: unknown = null;
    try {
      await appendEvents(seeded.project_id, [{ type: 'sales.lead.created', source: 'test' }], { quota: true });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(EventQuotaError);
    // Kortix's own producers are not custom emits: they still record.
    expect((await appendEvents(seeded.project_id, [{ type: 'sales.lead.created', source: 'test' }]))[0]!.deduped).toBe(false);
    const tomorrow = new Date(Date.now() + 86_400_000);
    expect((await appendEvents(seeded.project_id, [{ type: 'sales.lead.created', source: 'test' }], { quota: true, now: tomorrow }))[0]!.deduped).toBe(false);
    const [head] = await db.select().from(workspaceEventHeads).where(eq(workspaceEventHeads.projectId, seeded.project_id));
    expect(head).toMatchObject({ emitDay: tomorrow.toISOString().slice(0, 10), emitCount: 1 });
  });

  test('retention drops the weekly partitions past the window and keeps the rest', async () => {
    const old = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);
    await db.execute(sql`SELECT kortix.workspace_events_ensure_partitions(${old}::date, 0)`);
    await ensureEventPartitions();
    const partitions = async () =>
      (await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'workspace_events'`)).map((row) => Number(row.n))[0]!;
    const before = await partitions();
    const dropped = await dropOldEventPartitions(365);
    expect(dropped).toBeGreaterThan(0);
    expect(await partitions()).toBe(before - dropped);
    // The current week and the weeks ahead stay.
    expect(await dropOldEventPartitions(365)).toBe(0);
    const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(projectTriggerExecutions).where(and(eq(projectTriggerExecutions.projectId, seeded.project_id)));
    expect(Number(row!.n)).toBeGreaterThan(0);
  });
});
