/**
 * The workspace event log: append and read (flag `event_log`).
 *
 * Write first, react second. `appendEvents` commits the event and, in the same
 * transaction, one `events.route` job per event; the router
 * (projects/events/dispatch.ts) reacts only to committed rows. A producer that
 * appends inside its own transaction (`withDbTransaction`) commits the event
 * with the state change that produced it.
 *
 * One order per workspace. The append locks the workspace's
 * `workspace_event_heads` row until commit and takes the next positions under
 * it, so positions are gapless and rise in commit order: a reader that resumes
 * at `position > n` never misses a row. Append last in a transaction: the lock
 * holds every other append of the workspace until commit.
 */
import { jobQueue, workspaceEventHeads, workspaceEventKeys, workspaceEvents } from '@kortix/db';
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { db, withDbTransaction, afterDbCommit } from '../shared/db';
import { publishWorkspaceEvent } from '../shared/pg-broadcast';
import { projectFeatureFlagEnabled } from '../feature-flags/for-project';
import {
  boundEventData,
  eventTime,
  globPrefix,
  globToLike,
  type EventInput,
  type WorkspaceEvent,
} from './envelope';

export const EVENT_ROUTE_QUEUE = 'events.route';
/** A source key resolves to its event for this long; an older replay records a new event. */
export const EVENT_KEY_RETENTION_DAYS = 30;

export interface AppendedEvent {
  id: string;
  position: number;
  type: string;
  depth: number;
  /** True when the dedup key already named a stored event: nothing was written. */
  deduped: boolean;
}

const FLAG_TTL_MS = 30_000;
// replica-local: a 30 s memo of each project's `event_log` flag; a toggle reaches every replica within the TTL.
const flagMemo = new Map<string, { enabled: boolean; at: number }>();

/** The project's `event_log` flag, memoized for 30 s per replica. */
export async function eventLogEnabled(projectId: string): Promise<boolean> {
  const memo = flagMemo.get(projectId);
  if (memo && Date.now() - memo.at < FLAG_TTL_MS) return memo.enabled;
  const enabled = await projectFeatureFlagEnabled(projectId, 'event_log');
  flagMemo.set(projectId, { enabled, at: Date.now() });
  if (flagMemo.size > 10_000) flagMemo.delete(flagMemo.keys().next().value!);
  return enabled;
}

/** Drop the memo of one project, after its flag changed on this replica. */
export function forgetEventLogFlag(projectId: string): void {
  flagMemo.delete(projectId);
}

/**
 * Append events to a workspace's log. Returns null when the workspace's
 * `event_log` flag is off: nothing is recorded. `enabled` skips the flag read
 * for a caller that already resolved it.
 */
export async function appendEvents(
  projectId: string,
  inputs: EventInput[],
  opts: { enabled?: boolean; now?: Date } = {},
): Promise<AppendedEvent[] | null> {
  if (inputs.length === 0) return [];
  const enabled = opts.enabled ?? (await eventLogEnabled(projectId));
  if (!enabled) return null;
  const now = opts.now ?? new Date();
  const appended = await withDbTransaction(() => appendInTransaction(projectId, inputs, now));
  if (appended.some((event) => !event.deduped)) {
    // In a caller's transaction the NOTIFY waits for its commit; otherwise ours already committed.
    let deferred = false;
    afterDbCommit(() => {
      deferred = true;
      publishWorkspaceEvent(projectId);
    });
    if (!deferred) publishWorkspaceEvent(projectId);
  }
  return appended;
}

/** Append one event; see `appendEvents`. */
export async function appendEvent(
  projectId: string,
  input: EventInput,
  opts: { enabled?: boolean; now?: Date } = {},
): Promise<AppendedEvent | null> {
  const result = await appendEvents(projectId, [input], opts);
  return result ? result[0]! : null;
}

/**
 * Best-effort append for a producer whose own work must not fail when the log
 * write does (an inbound message, a turn end). A failure is logged by the caller's
 * `onError`; the occurrence itself still runs.
 */
export async function recordEvent(
  projectId: string,
  input: EventInput,
  onError: (error: unknown) => void,
): Promise<AppendedEvent | null> {
  try {
    return await appendEvent(projectId, input);
  } catch (error) {
    onError(error);
    return null;
  }
}

async function appendInTransaction(projectId: string, inputs: EventInput[], now: Date): Promise<AppendedEvent[]> {
  // 1. Take the workspace's head row lock. Every later step runs serialized
  //    against the other appends of this workspace.
  const [head] = await db
    .insert(workspaceEventHeads)
    .values({ projectId, position: 0 })
    .onConflictDoUpdate({ target: workspaceEventHeads.projectId, set: { updatedAt: sql`now()` } })
    .returning({ position: workspaceEventHeads.position });
  let position = head!.position;

  // 2. Source keys already stored resolve to their event (a provider replay).
  const keys = [...new Set(inputs.map((input) => input.dedupKey).filter((key): key is string => Boolean(key)))];
  const known = new Map<string, { eventId: string; position: number }>();
  if (keys.length > 0) {
    const rows = await db
      .select({ dedupKey: workspaceEventKeys.dedupKey, eventId: workspaceEventKeys.eventId, position: workspaceEventKeys.position })
      .from(workspaceEventKeys)
      .where(and(eq(workspaceEventKeys.projectId, projectId), inArray(workspaceEventKeys.dedupKey, keys)));
    for (const row of rows) known.set(row.dedupKey, { eventId: row.eventId, position: row.position });
  }

  // 3. Parents give depth and root. A parent outside this workspace links nothing.
  const parentIds = [...new Set(inputs.map((input) => input.causedBy).filter((id): id is string => Boolean(id)))];
  const parents = new Map<string, { rootId: string; depth: number }>();
  if (parentIds.length > 0) {
    const rows = await db
      .select({ eventId: workspaceEvents.eventId, rootId: workspaceEvents.rootId, depth: workspaceEvents.depth })
      .from(workspaceEvents)
      .where(and(eq(workspaceEvents.projectId, projectId), inArray(workspaceEvents.eventId, parentIds)));
    for (const row of rows) parents.set(row.eventId, { rootId: row.rootId, depth: row.depth });
  }

  const out: AppendedEvent[] = [];
  const rows: Array<typeof workspaceEvents.$inferInsert> = [];
  const keyRows: Array<typeof workspaceEventKeys.$inferInsert> = [];
  const jobs: Array<typeof jobQueue.$inferInsert> = [];
  for (const input of inputs) {
    const existing = input.dedupKey ? known.get(input.dedupKey) : undefined;
    if (existing) {
      out.push({ id: existing.eventId, position: existing.position, type: input.type, depth: 0, deduped: true });
      continue;
    }
    position += 1;
    const id = Bun.randomUUIDv7();
    const parent = input.causedBy ? parents.get(input.causedBy) : undefined;
    const depth = parent ? parent.depth + 1 : 0;
    const subject = input.subject ? input.subject.slice(0, 512) : null;
    rows.push({
      projectId,
      position,
      eventId: id,
      type: input.type,
      source: input.source.slice(0, 300),
      subject,
      occurredAt: eventTime(input.time, now),
      data: boundEventData(input.data),
      actorType: input.actor?.type ?? null,
      actorId: input.actor?.id ?? null,
      sessionId: input.sessionId ?? null,
      causedBy: parent ? input.causedBy! : null,
      rootId: parent ? parent.rootId : id,
      depth,
      audience: input.audience ?? null,
      dedupKey: input.dedupKey ?? null,
    });
    if (input.dedupKey) {
      keyRows.push({ projectId, dedupKey: input.dedupKey, eventId: id, position });
      known.set(input.dedupKey, { eventId: id, position });
    }
    // Events of one subject route in log order (shared/job-queue.ts claimJobs).
    jobs.push({
      queue: EVENT_ROUTE_QUEUE,
      jobKey: `${projectId}:${position}`,
      payload: { project_id: projectId, position, event_id: id },
      ...(subject ? { orderKey: `${projectId}:${subject}`, orderSeq: position } : {}),
    });
    out.push({ id, position, type: input.type, depth, deduped: false });
  }
  if (rows.length === 0) return out;

  await db.insert(workspaceEvents).values(rows);
  if (keyRows.length > 0) await db.insert(workspaceEventKeys).values(keyRows).onConflictDoNothing();
  await db.insert(jobQueue).values(jobs).onConflictDoNothing({ target: [jobQueue.queue, jobQueue.jobKey] });
  await db
    .update(workspaceEventHeads)
    .set({ position, updatedAt: sql`now()` })
    .where(eq(workspaceEventHeads.projectId, projectId));
  return out;
}

// ── Reads ───────────────────────────────────────────────────────────────────

type EventRow = typeof workspaceEvents.$inferSelect;

export function serializeEvent(row: EventRow): WorkspaceEvent {
  return {
    id: row.eventId,
    position: row.position,
    type: row.type,
    source: row.source,
    subject: row.subject,
    time: row.occurredAt.toISOString(),
    recorded_at: row.recordedAt.toISOString(),
    data: row.data ?? {},
    actor: row.actorType ? { type: row.actorType, id: row.actorId } : null,
    session_id: row.sessionId,
    caused_by: row.causedBy,
    root_id: row.rootId,
    depth: row.depth,
  };
}

export interface EventQuery {
  /** Events after this position, oldest first (a tail). */
  after?: number | null;
  /** Events before this position, newest first (paging back). */
  before?: number | null;
  limit?: number;
  /** Type globs; any one matches. */
  types?: string[];
  /** Source globs; any one matches. */
  sources?: string[];
  subject?: string | null;
  sessionId?: string | null;
  rootId?: string | null;
  /** The audiences the reader may see besides the whole workspace; `'all'` for a server-side read. */
  audiences?: EventAudiences;
}

function globCondition(column: typeof workspaceEvents.type | typeof workspaceEvents.source, patterns: string[]): SQL | undefined {
  const parts = patterns.map((pattern) =>
    pattern === '*' ? sql`true` : pattern.includes('*') ? sql`${column} LIKE ${globToLike(pattern)}` : eq(column, pattern),
  );
  return parts.length === 0 ? undefined : or(...parts);
}

/**
 * A page of a workspace's log. With `after`, oldest first from there; else
 * newest first, before `before` when given. At most 500 rows.
 */
export async function listEvents(projectId: string, query: EventQuery = {}): Promise<WorkspaceEvent[]> {
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
  const conditions: Array<SQL | undefined> = [eq(workspaceEvents.projectId, projectId)];
  if (query.after != null) conditions.push(gt(workspaceEvents.position, query.after));
  if (query.before != null) conditions.push(lt(workspaceEvents.position, query.before));
  if (query.types?.length) conditions.push(globCondition(workspaceEvents.type, query.types));
  if (query.sources?.length) conditions.push(globCondition(workspaceEvents.source, query.sources));
  if (query.subject) conditions.push(eq(workspaceEvents.subject, query.subject));
  if (query.sessionId) conditions.push(eq(workspaceEvents.sessionId, query.sessionId));
  if (query.rootId) conditions.push(eq(workspaceEvents.rootId, query.rootId));
  conditions.push(audienceCondition(query.audiences));
  const ascending = query.after != null;
  const rows = await db
    .select()
    .from(workspaceEvents)
    .where(and(...conditions))
    .orderBy(ascending ? asc(workspaceEvents.position) : desc(workspaceEvents.position))
    .limit(limit);
  return rows.map(serializeEvent);
}

/** Who reads: the audiences a person may see besides the whole workspace, or `'all'` for the server itself. */
export type EventAudiences = string[] | 'all';

function audienceCondition(audiences: EventAudiences | undefined): SQL | undefined {
  if (audiences === 'all') return undefined;
  return audiences && audiences.length > 0
    ? or(isNull(workspaceEvents.audience), inArray(workspaceEvents.audience, audiences))!
    : isNull(workspaceEvents.audience);
}

/** One event by id, or null. */
export async function getEvent(projectId: string, eventId: string, audiences?: EventAudiences): Promise<WorkspaceEvent | null> {
  const [row] = await db
    .select()
    .from(workspaceEvents)
    .where(and(eq(workspaceEvents.projectId, projectId), eq(workspaceEvents.eventId, eventId), audienceCondition(audiences)))
    .limit(1);
  return row ? serializeEvent(row) : null;
}

/** One event by position, or null. */
export async function getEventAt(projectId: string, position: number): Promise<WorkspaceEvent | null> {
  const [row] = await db
    .select()
    .from(workspaceEvents)
    .where(and(eq(workspaceEvents.projectId, projectId), eq(workspaceEvents.position, position)))
    .limit(1);
  return row ? serializeEvent(row) : null;
}

/** The events this one caused, oldest first (at most 200). */
export async function eventEffects(projectId: string, eventId: string, audiences?: EventAudiences): Promise<WorkspaceEvent[]> {
  const rows = await db
    .select()
    .from(workspaceEvents)
    .where(and(eq(workspaceEvents.projectId, projectId), eq(workspaceEvents.causedBy, eventId), audienceCondition(audiences)))
    .orderBy(asc(workspaceEvents.position))
    .limit(200);
  return rows.map(serializeEvent);
}

/** The chain from this event's parent up to its root, nearest first (at most 32 hops). */
export async function eventCauses(projectId: string, event: WorkspaceEvent, audiences?: EventAudiences): Promise<WorkspaceEvent[]> {
  const causes: WorkspaceEvent[] = [];
  let next = event.caused_by;
  while (next && causes.length < 32) {
    const parent = await getEvent(projectId, next, audiences);
    if (!parent) break;
    causes.push(parent);
    next = parent.caused_by;
  }
  return causes;
}

/** The workspace's last position (0 for an empty log). */
export async function headPosition(projectId: string): Promise<number> {
  const [row] = await db
    .select({ position: workspaceEventHeads.position })
    .from(workspaceEventHeads)
    .where(eq(workspaceEventHeads.projectId, projectId))
    .limit(1);
  return row?.position ?? 0;
}

/**
 * The types seen in the workspace since `since`, with counts and the last time
 * each was seen, most frequent first. Reads the recent partitions only.
 */
export async function eventTypeCounts(
  projectId: string,
  since: Date,
  prefix?: string,
): Promise<Array<{ type: string; count: number; last_at: string }>> {
  const rows = await db
    .select({
      type: workspaceEvents.type,
      count: sql<number>`count(*)::int`,
      lastAt: sql<Date>`max(${workspaceEvents.recordedAt})`,
    })
    .from(workspaceEvents)
    .where(
      and(
        eq(workspaceEvents.projectId, projectId),
        sql`${workspaceEvents.recordedAt} >= ${since.toISOString()}::timestamptz`,
        prefix ? sql`${workspaceEvents.type} LIKE ${globToLike(globPrefix(prefix))} || '%'` : undefined,
      ),
    )
    .groupBy(workspaceEvents.type)
    .orderBy(sql`count(*) DESC`)
    .limit(500);
  return rows.map((row) => ({ type: row.type, count: Number(row.count), last_at: new Date(row.lastAt).toISOString() }));
}

// ── Maintenance ─────────────────────────────────────────────────────────────

/** Keep weekly partitions supplied `weeksAhead` weeks ahead. Idempotent; serialised in SQL. */
export async function ensureEventPartitions(weeksAhead = 8): Promise<{ created: number; defaultPartitionHasRows: boolean }> {
  const [created] = Array.from(
    await db.execute<{ n: number }>(sql`SELECT kortix.workspace_events_ensure_partitions(current_date, ${weeksAhead}::integer) AS n`),
  );
  const [stray] = Array.from(
    await db.execute<{ present: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM kortix.workspace_events_default) AS present`),
  );
  return { created: Number(created?.n ?? 0), defaultPartitionHasRows: Boolean(stray?.present) };
}

/** Delete source keys older than EVENT_KEY_RETENTION_DAYS, at most `limit` per call. */
export async function pruneEventKeys(limit = 5_000): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM kortix.workspace_event_keys
     WHERE ctid IN (
       SELECT ctid FROM kortix.workspace_event_keys
        WHERE created_at < now() - make_interval(days => ${EVENT_KEY_RETENTION_DAYS})
        LIMIT ${limit})`);
  return Number((result as unknown as { count?: number }).count ?? 0);
}
