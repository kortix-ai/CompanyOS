/**
 * The router: which handlers an event reaches. It runs inside the append's
 * transaction (emit.ts), so an event and the handler runs it causes commit
 * together.
 *
 * Two kinds of handler:
 *   bound      the source names its trigger: a cron slot, a webhook URL, a
 *              manual fire, a connector subscription. The producer passes the
 *              run (payload, fire key) with the event.
 *   matched    the trigger names events: `on: { event: <glob> }` (`type: log`),
 *              an App's events (`type: app`), a merged change request
 *              (`type: change_request`). The router matches each enabled one.
 *
 * Loop guard: an event EVENT_MAX_DEPTH hops from its root reaches no matched
 * handler; each one it would have reached records a skipped run.
 */
import { projectTriggerExecutions, projectTriggerRuntime } from '@kortix/db';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { EVENT_MAX_DEPTH, anyGlobMatches, globMatches, type WorkspaceEvent } from '../../events/envelope';
import { db } from '../../shared/db';
import { isAppPlatformEventName } from '../lib/app-platform-events';
import {
  MONITOR_BURST_WINDOW_MS,
  MONITOR_RATE_WINDOW_MS,
  buildAppEventPayload,
  monitorRateVerdict,
  nextMonitorSuppression,
} from '../lib/monitor-events';
import { changeRequestMatches, type MergedChangeRequest } from '../lib/runtime-triggers';
import { triggerFilterMatches } from '../lib/trigger-payload';
import type { GitTriggerSpec } from '../trigger-types';
import type { HandlerRun } from './handler-runs';

/** Trigger types the router matches against events. Every other type is bound by its source. */
export const MATCHED_TRIGGER_TYPES = ['log', 'app', 'change_request'] as const;

export interface Handler {
  spec: GitTriggerSpec;
  /** `suppressed_until`, `suppression_count` of an App trigger (its event rate). */
  suppressedUntil: Date | null;
  suppressionCount: number | null;
  /** Runs of an App trigger in the trailing hour and minute, counted once per emit. */
  window?: { hourCount: number; burstCount: number };
}

/** The enabled matched handlers of a workspace. Read before the append takes the head lock. */
export async function loadMatchedHandlers(projectId: string): Promise<Handler[]> {
  const rows = await db
    .select({
      enabled: projectTriggerRuntime.enabled,
      scheduleSpec: projectTriggerRuntime.scheduleSpec,
      suppressedUntil: projectTriggerRuntime.suppressedUntil,
      suppressionCount: projectTriggerRuntime.suppressionCount,
    })
    .from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, projectId), inArray(projectTriggerRuntime.triggerType, [...MATCHED_TRIGGER_TYPES])));
  return rows
    .filter((row) => row.enabled && row.scheduleSpec && (row.scheduleSpec as { enabled?: boolean }).enabled !== false)
    .map((row) => ({
      spec: row.scheduleSpec as unknown as GitTriggerSpec,
      suppressedUntil: row.suppressedUntil ?? null,
      suppressionCount: row.suppressionCount ?? null,
    }));
}

// ── `type: log` ─────────────────────────────────────────────────────────────

/** True when the event is one the trigger names: a type glob, then the source and subject globs. */
export function logTriggerMatches(spec: Pick<GitTriggerSpec, 'log'>, event: Pick<WorkspaceEvent, 'type' | 'source' | 'subject'>): boolean {
  const log = spec.log;
  if (!log || !anyGlobMatches(log.types, event.type)) return false;
  if (log.source && !globMatches(log.source, event.source)) return false;
  if (log.subject && !globMatches(log.subject, event.subject ?? '')) return false;
  return true;
}

/** The fire payload of a log trigger: the whole event under `event`. */
export function logEventPayload(spec: GitTriggerSpec, event: WorkspaceEvent, firedAt: Date): Record<string, unknown> {
  return {
    event: {
      id: event.id,
      position: event.position,
      type: event.type,
      source: event.source,
      subject: event.subject,
      time: event.time,
      data: event.data,
      actor: event.actor,
      session_id: event.session_id,
      caused_by: event.caused_by,
      root_id: event.root_id,
      depth: event.depth,
    },
    trigger: { slug: spec.slug, type: 'log', kind: 'git' },
    fired_at: firedAt.toISOString(),
  };
}

// ── `type: app` ─────────────────────────────────────────────────────────────

/** The App event an `app.<app>.<event>` event carries: what the App posted. */
export interface AppEventData {
  app: string;
  name: string;
  payload?: Record<string, unknown> | null;
  id?: string | null;
  test?: boolean;
  /** Kortix wrote it about the App (`kortix.app.crashed|silent|recovered`). */
  platform?: boolean;
}

function appEventData(event: Pick<WorkspaceEvent, 'type' | 'data'>): AppEventData | null {
  if (!event.type.startsWith('app.')) return null;
  const data = event.data as Partial<AppEventData>;
  return typeof data.app === 'string' && typeof data.name === 'string' ? (data as AppEventData) : null;
}

/**
 * An App trigger hears its App's own events (`event: "*"` or the exact name),
 * and a Kortix platform event only when it names it exactly: `event: "*"`
 * never hears `kortix.app.*`.
 */
export function appTriggerMatches(spec: GitTriggerSpec, data: AppEventData): boolean {
  if (spec.type !== 'app' || spec.app !== data.app) return false;
  const named = spec.filter?.['event.name'];
  if (data.platform || isAppPlatformEventName(data.name)) return named === data.name;
  return named === undefined || named === '*' || named === data.name;
}

export function appEventPayload(spec: GitTriggerSpec, data: AppEventData, emittedAt: Date): Record<string, unknown> {
  const line: Record<string, unknown> = { name: data.name, data: data.payload ?? {} };
  if (data.id) line.id = data.id;
  if (data.test) line.test = true;
  if (data.platform) line.platform = true;
  return buildAppEventPayload({ slug: spec.slug, app: data.app, line, emittedAt });
}

/**
 * The event rate of an App trigger (60 an hour, 30 a minute): a run over it
 * records `skipped`, opens a 10-minute suppression, and the third suppression
 * in 24 h turns the trigger off. Counted from the trigger's runs.
 */
async function appRateSkip(projectId: string, handler: Handler, now: Date): Promise<string | null> {
  if (!handler.window) {
    const [row] = await db
      .select({
        hourCount: sql<number>`count(*)`,
        burstCount: sql<number>`count(*) filter (where ${projectTriggerExecutions.createdAt} >= ${new Date(now.getTime() - MONITOR_BURST_WINDOW_MS).toISOString()}::timestamptz)`,
      })
      .from(projectTriggerExecutions)
      .where(
        and(
          eq(projectTriggerExecutions.projectId, projectId),
          eq(projectTriggerExecutions.slug, handler.spec.slug),
          gte(projectTriggerExecutions.createdAt, new Date(now.getTime() - MONITOR_RATE_WINDOW_MS)),
        ),
      );
    handler.window = { hourCount: Number(row?.hourCount ?? 0), burstCount: Number(row?.burstCount ?? 0) };
  }
  const window = handler.window;
  const verdict = monitorRateVerdict({ ...window, suppressedUntil: handler.suppressedUntil }, now);
  // Every run counts against the window, a suppressed one too (it is stored).
  window.hourCount += 1;
  window.burstCount += 1;
  if (verdict === 'accept') return null;
  const suppression = nextMonitorSuppression({ now, suppressedUntil: handler.suppressedUntil, suppressionCount: handler.suppressionCount });
  if (suppression.opensNewEpisode) {
    handler.suppressedUntil = suppression.suppressedUntil;
    handler.suppressionCount = suppression.suppressionCount;
    await db
      .update(projectTriggerRuntime)
      .set({
        suppressedUntil: suppression.suppressedUntil,
        suppressionCount: suppression.suppressionCount,
        updatedAt: now,
        ...(suppression.autoDisable
          ? {
              enabled: false,
              lastError: `App trigger turned off after ${suppression.suppressionCount} event-rate suppressions in 24 h: send fewer events or narrow its event, then turn it on again`,
              lastAttemptAt: now,
            }
          : {}),
      })
      .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, handler.spec.slug)));
  }
  return `event rate limit: more than 60 events an hour or 30 a minute; suppressed until ${suppression.suppressedUntil.toISOString()}`;
}

// ── `type: change_request` ──────────────────────────────────────────────────

function mergedChangeRequest(event: Pick<WorkspaceEvent, 'type' | 'data'>): MergedChangeRequest | null {
  if (event.type !== 'change_request.merged') return null;
  const data = event.data as Partial<MergedChangeRequest>;
  return typeof data.cr_id === 'string' && typeof data.base_ref === 'string' ? (data as MergedChangeRequest) : null;
}

export function changeRequestPayload(spec: GitTriggerSpec, cr: MergedChangeRequest, firedAt: Date): Record<string, unknown> {
  return {
    change_request: cr,
    // A kortix.yaml slug has no `.`; a runtime id does (`trigger.<hex>`).
    trigger: { slug: spec.slug, type: spec.type, kind: spec.slug.includes('.') ? 'runtime' : 'declared' },
    fired_at: firedAt.toISOString(),
  };
}

// ── Matching ────────────────────────────────────────────────────────────────

/** The matched handler runs one new event causes. */
export async function matchEvent(projectId: string, event: WorkspaceEvent, handlers: readonly Handler[], now: Date): Promise<HandlerRun[]> {
  const runs: HandlerRun[] = [];
  const app = appEventData(event);
  const cr = mergedChangeRequest(event);
  for (const handler of handlers) {
    const spec = handler.spec;
    let run: HandlerRun | null = null;
    if (spec.type === 'log' && logTriggerMatches(spec, event)) {
      run = { spec, source: 'log', payload: logEventPayload(spec, event, now), eventId: event.id };
    } else if (spec.type === 'app' && app && appTriggerMatches(spec, app)) {
      run = { spec, source: 'app', payload: appEventPayload(spec, app, new Date(event.time)), eventId: event.id };
    } else if (spec.type === 'change_request' && cr && changeRequestMatches(spec, cr)) {
      run = { spec, source: 'change_request', payload: changeRequestPayload(spec, cr, now), eventId: event.id };
    }
    if (!run) continue;
    // A delivery the trigger's filter refuses is not a run of it.
    if (!triggerFilterMatches(spec, run.payload)) continue;
    if (event.depth >= EVENT_MAX_DEPTH) {
      run.skip = `event ${event.id} is ${event.depth} hops from its root (limit ${EVENT_MAX_DEPTH}): a loop guard held it`;
    } else if (spec.type === 'app' && !app?.test) {
      run.skip = await appRateSkip(projectId, handler, now);
    }
    runs.push(run);
  }
  return runs;
}
