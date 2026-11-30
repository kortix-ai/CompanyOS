/**
 * The workspace events Kortix itself produces (flag `event_log`). Each producer
 * writes before the occurrence is acted on, and never fails the occurrence: a
 * write that throws is logged and the work goes on (`recordEvent`).
 *
 *   session.message.sent      a person or an agent sends a message to a session   ┐ only while a
 *   session.created           a session exists; caused by the event that started it │ trigger of the
 *   session.turn.completed    a root turn ended                                      │ workspace names
 *   session.turn.failed       a root turn ended in an error                          ┘ the type
 *   schedule.fired            a schedule slot of a trigger came due
 *   webhook.received          a trigger's webhook was called
 *   connector.<app>.<event>   a connector event (Composio or a Kortix poll)
 *   app.<app>.<event>         an App emitted an event
 *   change_request.merged     a change request merged
 *   trigger.fired_manually    a person or agent fired a trigger by hand
 *
 * A private session's events carry its owner as their audience: a workspace
 * reader who cannot open the session does not read them in the log.
 */
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { anyGlobMatches, type EventInput } from '../../events/envelope';
import { eventLogEnabled, recordEvent } from '../../events/log';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';

function warn(type: string, projectId: string) {
  return (error: unknown) =>
    logger.warn('[events] not recorded', { type, projectId, error: error instanceof Error ? error.message : String(error) });
}

const INTEREST_TTL_MS = 30_000;
// replica-local: a 30 s memo of each workspace's log-trigger type globs; a trigger change reaches every replica within the TTL.
const interest = new Map<string, { patterns: string[]; at: number }>();

/**
 * True when a `type: log` trigger of the workspace names this type. Kortix's
 * own session chatter (every prompt, every turn) is recorded only then: the log
 * holds what the company does, not each step of a session.
 */
export async function eventTypeWanted(projectId: string, type: string): Promise<boolean> {
  if (!(await eventLogEnabled(projectId))) return false;
  let entry = interest.get(projectId);
  if (!entry || Date.now() - entry.at >= INTEREST_TTL_MS) {
    const { logTriggers } = await import('./dispatch');
    const specs = await logTriggers(projectId);
    entry = { patterns: specs.flatMap((spec) => spec.log?.types ?? []), at: Date.now() };
    interest.set(projectId, entry);
    if (interest.size > 10_000) interest.delete(interest.keys().next().value!);
  }
  return anyGlobMatches(entry.patterns, type);
}

/** Record a session event only when a trigger of the workspace wants its type. */
export async function produceIfWanted(projectId: string, input: EventInput): Promise<string | null> {
  try {
    if (!(await eventTypeWanted(projectId, input.type))) return null;
  } catch (error) {
    warn(input.type, projectId)(error);
    return null;
  }
  return produce(projectId, input);
}

/** Record one event, best effort. The event id, or null when the log is off or the write failed. */
export async function produce(projectId: string, input: EventInput): Promise<string | null> {
  const recorded = await recordEvent(projectId, input, warn(input.type, projectId));
  return recorded?.id ?? null;
}

/** The audience of an event about a session: its owner for a private session, else the workspace. */
export function sessionAudience(session: { visibility?: string | null; createdBy?: string | null }): string | null {
  return session.visibility === 'private' && session.createdBy ? `user:${session.createdBy}` : null;
}

/**
 * What an event about a session needs from its row: the audience and the event
 * that started it. Null when the session is gone or the log is off (no read then).
 */
export async function sessionEventContext(
  projectId: string,
  sessionId: string,
  type: string,
): Promise<{ audience: string | null; causedBy: string | null } | null> {
  if (!(await eventTypeWanted(projectId, type))) return null;
  const [row] = await db
    .select({ visibility: projectSessions.visibility, createdBy: projectSessions.createdBy, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!row) return null;
  const cause = (row.metadata as Record<string, unknown> | null)?.caused_by_event_id;
  return { audience: sessionAudience(row), causedBy: typeof cause === 'string' ? cause : null };
}

/** A segment of an event type: lower case, `[a-z0-9_-]`, never empty. */
export function typeSegment(value: string | null | undefined, fallback = 'unknown'): string {
  const segment = (value ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  return segment || fallback;
}

/** An event name of an App or a connector as one or more type segments: `order.created` stays two. */
export function typeSegments(value: string | null | undefined, fallback = 'event'): string {
  const parts = (value ?? '').split('.').map((part) => typeSegment(part, '')).filter(Boolean).slice(0, 5);
  return parts.length > 0 ? parts.join('.') : fallback;
}

export function sessionMessageEvent(input: {
  sessionId: string;
  text: string;
  key: string;
  author: { type: 'person' | 'session'; id: string };
  audience: string | null;
  causedBy?: string | null;
}): EventInput {
  return {
    type: 'session.message.sent',
    source: input.author.type === 'session' ? `session:${input.author.id}` : `person:${input.author.id}`,
    subject: input.sessionId,
    sessionId: input.sessionId,
    data: { text: input.text, session_id: input.sessionId },
    actor: input.author,
    audience: input.audience,
    causedBy: input.causedBy ?? null,
    dedupKey: input.key,
  };
}

export function sessionCreatedEvent(input: {
  sessionId: string;
  agent: string;
  source: string;
  createdBy: string | null;
  audience: string | null;
  causedBy: string | null;
  trigger?: string | null;
}): EventInput {
  return {
    type: 'session.created',
    source: 'kortix',
    subject: input.sessionId,
    sessionId: input.sessionId,
    data: { session_id: input.sessionId, agent: input.agent, origin: input.source, trigger: input.trigger ?? null },
    actor: input.createdBy ? { type: 'person', id: input.createdBy } : { type: 'system' },
    audience: input.audience,
    causedBy: input.causedBy,
    dedupKey: `session.created:${input.sessionId}`,
  };
}

export function sessionTurnEndedEvent(input: {
  sessionId: string;
  turnId: string;
  failed: boolean;
  reason: string | null;
  error: string | null;
  audience: string | null;
  causedBy: string | null;
}): EventInput {
  return {
    type: input.failed ? 'session.turn.failed' : 'session.turn.completed',
    source: `session:${input.sessionId}`,
    subject: input.sessionId,
    sessionId: input.sessionId,
    data: { session_id: input.sessionId, turn_id: input.turnId, reason: input.reason, ...(input.error ? { error: input.error } : {}) },
    actor: { type: 'session', id: input.sessionId },
    audience: input.audience,
    causedBy: input.causedBy,
    dedupKey: `session.turn:${input.sessionId}:${input.turnId}`,
  };
}

/** The event a trigger source produces before its trigger fires. `key` is the fire's own idempotency key. */
export function triggerSourceEvent(input: {
  kind: 'schedule' | 'webhook' | 'manual';
  slug: string;
  key: string;
  data: Record<string, unknown>;
  actor?: { type: 'person' | 'session'; id: string } | null;
}): EventInput {
  const type = input.kind === 'schedule' ? 'schedule.fired' : input.kind === 'webhook' ? 'webhook.received' : 'trigger.fired_manually';
  return {
    type,
    source: `trigger:${input.slug}`,
    subject: input.slug,
    data: { trigger: input.slug, ...input.data },
    actor: input.actor ?? (input.kind === 'webhook' ? { type: 'external' } : { type: 'system' }),
    dedupKey: `${type}:${input.key}`,
  };
}

export function connectorEvent(input: {
  app: string | null;
  provider: string;
  connector: string | null;
  eventType: string;
  eventId: string;
  occurredAt: string;
  data: unknown;
}): EventInput {
  const app = typeSegment(input.app ?? input.connector ?? input.provider);
  return {
    type: `connector.${app}.${typeSegments(input.eventType)}`,
    source: `connector:${input.connector ?? app}`,
    subject: null,
    time: input.occurredAt,
    data: {
      event_type: input.eventType,
      provider: input.provider,
      app: input.app,
      connector: input.connector,
      payload: input.data,
    },
    actor: { type: 'external' },
    dedupKey: `connector:${input.provider}:${input.eventId}`,
  };
}

export function appEvent(input: { appSlug: string; appId: string; name: string; id: string | null; data: unknown; test?: boolean }): EventInput {
  return {
    type: `app.${typeSegment(input.appSlug)}.${typeSegments(input.name)}`,
    source: `app:${input.appSlug}`,
    subject: input.appSlug,
    data: { name: input.name, app: input.appSlug, payload: input.data ?? null, ...(input.test ? { test: true } : {}) },
    actor: { type: 'agent', id: `app:${input.appSlug}` },
    dedupKey: input.id ? `app:${input.appId}:${input.id}` : null,
  };
}

export function changeRequestMergedEvent(input: {
  crId: string;
  number: number | null;
  title: string | null;
  baseRef: string;
  headRef: string | null;
  mergeCommitSha: string | null;
  mergedBy: string | null;
}): EventInput {
  return {
    type: 'change_request.merged',
    source: 'kortix',
    subject: input.number != null ? `cr:${input.number}` : `cr:${input.crId}`,
    data: {
      cr_id: input.crId,
      number: input.number,
      title: input.title,
      base_ref: input.baseRef,
      head_ref: input.headRef,
      merge_commit_sha: input.mergeCommitSha,
    },
    actor: input.mergedBy ? { type: 'person', id: input.mergedBy } : { type: 'system' },
    dedupKey: `change_request.merged:${input.crId}`,
  };
}
