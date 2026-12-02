/**
 * The workspace event log: append and read.
 *
 * Write first, react second. Producers append through `emit`
 * (projects/events/emit.ts), which routes each new event to its handlers in
 * the same transaction: the event and the handler runs it causes commit
 * together, or not at all. A producer that emits inside its own transaction
 * (`withDbTransaction`) commits them with the state change that produced it.
 *
 * One order per workspace. The append locks the workspace's
 * `workspace_event_heads` row until commit and takes the next positions under
 * it, so positions are gapless and rise in commit order: a reader that resumes
 * at `position > n` never misses a row. Append last in a transaction: the lock
 * holds every other append of the workspace until commit.
 */
import { workspaceEventHeads, workspaceEventKeys, workspaceEvents } from '@kortix/db';
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { db, withDbTransaction, afterDbCommit } from '../shared/db';
import { publishWorkspaceEvent } from '../shared/pg-broadcast';
import {
  boundEventData,
  eventTime,
  globPrefix,
  globToLike,
  type EventInput,
  type WorkspaceEvent,
} from './envelope';

/** A source key resolves to its event for this long; an older replay records a new event. */
export const EVENT_KEY_RETENTION_DAYS = 30;
/** Custom events (POST /events, `kortix events emit`, an App's events) one workspace may record per UTC day. */
export const EVENT_EMIT_DAILY_MAX = 100_000;
/**
 * Bytes of event data one workspace may record per UTC day, every producer
 * counted. Past it a custom emit is refused, and Kortix's own producers record
 * the envelope without its data (`EVENT_DATA_WITHHELD`).
 */
export const EVENT_EMIT_DAILY_BYTES = 256 * 1024 * 1024;
/** The data of an event recorded past the daily byte budget. */
export const EVENT_DATA_WITHHELD = { withheld: 'event_quota' } as const;

/** A custom emit past the workspace's daily quota: nothing was recorded. */
export class EventQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventQuotaError';
  }
}

export interface AppendedEvent {
  id: string;
  position: number;
  type: string;
  depth: number;
  /** True when the dedup key already named a stored event: nothing was written. */
  deduped: boolean;
  /** The stored event; null when `deduped`. */
  event: WorkspaceEvent | null;
}

/**
 * Append events to a workspace's log, in the caller's transaction when there
 * is one. Append last in a transaction: the head lock holds every other
 * append of the workspace until commit.
 */
export async function appendEvents(
  projectId: string,
  inputs: EventInput[],
  /** `quota`: custom emits, counted against the workspace's daily quota (EventQuotaError past it). */
  opts: { now?: Date; quota?: boolean } = {},
): Promise<AppendedEvent[]> {
  if (inputs.length === 0) return [];
  const now = opts.now ?? new Date();
  const appended = await withDbTransaction(() => appendInTransaction(projectId, inputs, now, opts.quota === true));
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
export async function appendEvent(projectId: string, input: EventInput, opts: { now?: Date } = {}): Promise<AppendedEvent> {
  return (await appendEvents(projectId, [input], opts))[0]!;
}

async function appendInTransaction(projectId: string, inputs: EventInput[], now: Date, quota: boolean): Promise<AppendedEvent[]> {
  // 1. Take the workspace's head row lock. Every later step runs serialized
  //    against the other appends of this workspace.
  const [head] = await db
    .insert(workspaceEventHeads)
    .values({ projectId, position: 0 })
    .onConflictDoUpdate({ target: workspaceEventHeads.projectId, set: { updatedAt: sql`now()` } })
    .returning({ position: workspaceEventHeads.position, emitDay: workspaceEventHeads.emitDay, emitCount: workspaceEventHeads.emitCount, emitBytes: workspaceEventHeads.emitBytes });
  let position = head!.position;
  const today = now.toISOString().slice(0, 10);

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
  for (const input of inputs) {
    const existing = input.dedupKey ? known.get(input.dedupKey) : undefined;
    if (existing) {
      out.push({ id: existing.eventId, position: existing.position, type: input.type, depth: 0, deduped: true, event: null });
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
    const row = rows[rows.length - 1]!;
    out.push({
      id,
      position,
      type: input.type,
      depth,
      deduped: false,
      event: serializeEvent({ ...row, occurredAt: row.occurredAt as Date, recordedAt: now } as EventRow),
    });
  }
  if (rows.length === 0) return out;

  // Every append counts its data against the workspace's daily byte budget, under the head lock;
  // custom emits also count against the daily event quota.
  const sameDay = head!.emitDay === today;
  const dataBytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data ?? {}));
  const emit = {
    emitDay: today,
    emitCount: sameDay ? head!.emitCount : 0,
    emitBytes: (sameDay ? head!.emitBytes : 0) + rows.reduce((sum, row) => sum + dataBytes(row.data), 0),
  };
  if (quota) {
    emit.emitCount += rows.length;
    if (emit.emitCount > EVENT_EMIT_DAILY_MAX) throw new EventQuotaError(`this workspace recorded ${EVENT_EMIT_DAILY_MAX} custom events today (UTC): the quota resets at 00:00 UTC`);
    if (emit.emitBytes > EVENT_EMIT_DAILY_BYTES) throw new EventQuotaError(`this workspace recorded ${EVENT_EMIT_DAILY_BYTES / 1024 / 1024} MiB of event data today (UTC): the quota resets at 00:00 UTC`);
  } else if (emit.emitBytes > EVENT_EMIT_DAILY_BYTES) {
    // Kortix's own producers are never refused (a webhook still fires): the event keeps its envelope, not its data.
    for (const row of rows) row.data = EVENT_DATA_WITHHELD;
    for (const appended of out) if (appended.event) appended.event = { ...appended.event, data: EVENT_DATA_WITHHELD };
    emit.emitBytes = (sameDay ? head!.emitBytes : 0) + rows.length * dataBytes(EVENT_DATA_WITHHELD);
  }
  await db.insert(workspaceEvents).values(rows);
  if (keyRows.length > 0) await db.insert(workspaceEventKeys).values(keyRows).onConflictDoNothing();
  await db
    .update(workspaceEventHeads)
    .set({ position, ...emit, updatedAt: sql`now()` })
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
    audience: row.audience ?? null,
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

/**
 * Who reads. `'all'`: the server itself. A list: a person's direct grants
 * (`user:<id>`); the query then also returns the rows whose grants need a
 * per-reader check (a session, a channel thread, an App, its source's runs), which the
 * caller filters (projects/events/visibility.ts). Absent: public rows only.
 */
export type EventAudiences = string[] | 'all';

/** The grant kinds the database cannot decide alone. */
const SCOPED_GRANT = /^(?:session:|thread:|app:|runs$)/;
export function isScopedGrant(grant: string): boolean {
  return SCOPED_GRANT.test(grant);
}

function audienceCondition(audiences: EventAudiences | undefined): SQL | undefined {
  if (audiences === 'all') return undefined;
  if (!audiences) return isNull(workspaceEvents.audience);
  const direct = audiences.length > 0
    ? sql`${workspaceEvents.audience} && ARRAY[${sql.join(audiences.map((grant) => sql`${grant}`), sql`, `)}]::text[]`
    : sql`false`;
  return or(
    isNull(workspaceEvents.audience),
    direct,
    sql`EXISTS (SELECT 1 FROM unnest(${workspaceEvents.audience}) AS grant_ WHERE grant_ LIKE 'session:%' OR grant_ LIKE 'thread:%' OR grant_ LIKE 'app:%' OR grant_ = 'runs')`,
  )!;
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
  /** The reader's direct grants: counts cover public events and these only, never a type the reader may not see. */
  direct: string[] = [],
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
        or(
          isNull(workspaceEvents.audience),
          direct.length > 0 ? sql`${workspaceEvents.audience} && ARRAY[${sql.join(direct.map((grant) => sql`${grant}`), sql`, `)}]::text[]` : sql`false`,
        ),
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

/**
 * Retention: drop the weekly partitions that ended more than `retentionDays`
 * ago (DETACH, then DROP). Returns how many weeks it dropped.
 */
export async function dropOldEventPartitions(retentionDays: number): Promise<number> {
  const keepWeeks = Math.max(1, Math.ceil(retentionDays / 7));
  const [dropped] = Array.from(
    await db.execute<{ n: number }>(sql`SELECT kortix.workspace_events_drop_partitions(${keepWeeks}::integer) AS n`),
  );
  return Number(dropped?.n ?? 0);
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
