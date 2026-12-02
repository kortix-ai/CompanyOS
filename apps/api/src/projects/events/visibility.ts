/**
 * Who may read an event. An event with no audience is public to the
 * workspace's readers. Otherwise a reader needs one of its grants:
 *
 *   user:<id>      that person
 *   session:<id>   whoever may open that session
 *   thread:<key>   whoever may open the session the channel thread landed in
 *                  (a thread no session holds reads for nobody)
 *   runs           whoever may see one of the event's handler runs: a run with
 *                  no session, or one whose session they may open (the rule of
 *                  a trigger's run history)
 *
 * Session decisions are the session routes' own (`loadVisibleSessionsForList`).
 * A handler reads the same way as its owner (`handlerMayRead`); a kortix.yaml
 * handler has no owner and reads what every workspace member may read.
 */
import { chatThreads, projectSessions, projectTriggerExecutions } from '@kortix/db';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { WorkspaceEvent } from '../../events/envelope';
import { db } from '../../shared/db';
import { loadVisibleSessionsForList } from '../lib/session-visibility';
import { privateSpaceMemberIds } from '../../shared/space-access';
import type { ProjectRow } from '../lib/serializers';

export interface EventReader {
  loaded: { row: ProjectRow; userId: string; actor?: Parameters<typeof loadVisibleSessionsForList>[0]['actor'] };
  /** The session credential the reader calls with, if any. */
  binding: string | null;
}

type Grants = { users: string[]; sessions: string[]; threads: string[]; runs: boolean };

function grantsOf(event: Pick<WorkspaceEvent, 'audience'>): Grants | null {
  if (!event.audience) return null;
  const grants: Grants = { users: [], sessions: [], threads: [], runs: false };
  for (const grant of event.audience) {
    if (grant.startsWith('user:')) grants.users.push(grant.slice(5));
    else if (grant.startsWith('session:')) grants.sessions.push(grant.slice(8));
    else if (grant.startsWith('thread:')) grants.threads.push(grant.slice(7));
    else if (grant === 'runs') grants.runs = true;
  }
  return grants;
}

/** `<platform>:<workspace>:<thread>`: the thread id is everything after the second colon. */
function threadKey(key: string): { platform: string; workspaceId: string; threadId: string } | null {
  const first = key.indexOf(':');
  const second = first < 0 ? -1 : key.indexOf(':', first + 1);
  if (first < 1 || second < 0) return null;
  return { platform: key.slice(0, first), workspaceId: key.slice(first + 1, second), threadId: key.slice(second + 1) };
}

/** The sessions the scoped grants of these events point at: by thread, and by event (its runs). */
async function scopedSessions(projectId: string, events: ReadonlyArray<WorkspaceEvent & { grants: Grants }>) {
  const threadKeys = [...new Set(events.flatMap((event) => event.grants.threads))];
  const runEvents = events.filter((event) => event.grants.runs).map((event) => event.id);
  const byThread = new Map<string, string>();
  for (const key of threadKeys) {
    const parsed = threadKey(key);
    if (!parsed) continue;
    const [row] = await db
      .select({ sessionId: chatThreads.sessionId })
      .from(chatThreads)
      .where(and(eq(chatThreads.projectId, projectId), eq(chatThreads.platform, parsed.platform), eq(chatThreads.platformTeamId, parsed.workspaceId), eq(chatThreads.threadId, parsed.threadId)))
      .limit(1);
    if (row) byThread.set(key, row.sessionId);
  }
  const runsByEvent = new Map<string, Array<string | null>>();
  if (runEvents.length > 0) {
    const rows = await db
      .select({ eventId: projectTriggerExecutions.eventId, sessionId: projectTriggerExecutions.sessionId })
      .from(projectTriggerExecutions)
      .where(and(eq(projectTriggerExecutions.projectId, projectId), inArray(projectTriggerExecutions.eventId, runEvents)));
    for (const row of rows) runsByEvent.set(row.eventId!, [...(runsByEvent.get(row.eventId!) ?? []), row.sessionId ?? null]);
  }
  return { byThread, runsByEvent };
}

/** The decision for one event, given the sessions the reader may open. */
function granted(
  event: WorkspaceEvent & { grants: Grants },
  mayOpen: (sessionId: string) => boolean,
  userId: string | null,
  scoped: Awaited<ReturnType<typeof scopedSessions>>,
): boolean {
  const { grants } = event;
  if (userId && grants.users.includes(userId)) return true;
  if (grants.sessions.some(mayOpen)) return true;
  if (grants.threads.some((key) => {
    const sessionId = scoped.byThread.get(key);
    return Boolean(sessionId && mayOpen(sessionId));
  })) return true;
  if (grants.runs) {
    const runs = scoped.runsByEvent.get(event.id) ?? [];
    // No run yet, or a run with no session: as public as a trigger's run history.
    if (runs.length === 0 || runs.some((sessionId) => !sessionId || mayOpen(sessionId))) return true;
  }
  return false;
}

/** The events of `events` this reader may read, in order. */
export async function visibleEvents(reader: EventReader, events: readonly WorkspaceEvent[]): Promise<WorkspaceEvent[]> {
  const scopedEvents = events.flatMap((event) => {
    const grants = grantsOf(event);
    return grants ? [{ ...event, grants }] : [];
  });
  if (scopedEvents.length === 0) return [...events];
  const projectId = reader.loaded.row.projectId;
  const scoped = await scopedSessions(projectId, scopedEvents);
  const sessionIds = [
    ...scopedEvents.flatMap((event) => event.grants.sessions),
    ...scoped.byThread.values(),
    ...[...scoped.runsByEvent.values()].flat().filter((id): id is string => Boolean(id)),
  ];
  const visible = await loadVisibleSessionsForList(reader.loaded, sessionIds, reader.binding, reader.binding, { triggerReaderRead: true, personRead: true });
  const allowed = new Set(
    scopedEvents
      .filter((event) => granted(event, (id) => visible.has(id), reader.loaded.userId, scoped))
      .map((event) => event.id),
  );
  return events.filter((event) => !event.audience || allowed.has(event.id));
}

/** One event: may this reader read it? */
export async function eventVisibleTo(reader: EventReader, event: WorkspaceEvent): Promise<boolean> {
  return (await visibleEvents(reader, [event])).length === 1;
}

/** A session every member of the workspace may open: `project` visibility, outside a private channel. */
async function workspaceSessions(projectId: string, sessionIds: readonly string[]): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const rows = await db
    .select({ sessionId: projectSessions.sessionId, visibility: projectSessions.visibility, spaceId: projectSessions.spaceId })
    .from(projectSessions)
    .where(and(eq(projectSessions.projectId, projectId), inArray(projectSessions.sessionId, [...new Set(sessionIds)]), isNotNull(projectSessions.sessionId)));
  const open = new Set<string>();
  for (const row of rows) {
    if (row.visibility !== 'project') continue;
    if (row.spaceId && (await privateSpaceMemberIds(row.spaceId))) continue;
    open.add(row.sessionId);
  }
  return open;
}

/**
 * May a handler react to this event? A handler reads as its owner (the person
 * who built it at run time); a kortix.yaml handler has none and reads what
 * every workspace member may. A handler that wakes a session reads that
 * session's own events.
 */
export async function handlerMayRead(input: {
  project: ProjectRow;
  ownerUserId: string | null;
  pinnedSessionId: string | null;
  event: WorkspaceEvent;
}): Promise<boolean> {
  const grants = grantsOf(input.event);
  if (!grants) return true;
  if (input.pinnedSessionId && grants.sessions.includes(input.pinnedSessionId)) return true;
  if (input.ownerUserId) {
    return eventVisibleTo({ loaded: { row: input.project, userId: input.ownerUserId }, binding: null }, input.event);
  }
  const scopedEvent = { ...input.event, grants };
  const scoped = await scopedSessions(input.project.projectId, [scopedEvent]);
  const open = await workspaceSessions(input.project.projectId, [
    ...grants.sessions,
    ...scoped.byThread.values(),
    ...[...scoped.runsByEvent.values()].flat().filter((id): id is string => Boolean(id)),
  ]);
  return granted(scopedEvent, (id) => open.has(id), null, scoped);
}
