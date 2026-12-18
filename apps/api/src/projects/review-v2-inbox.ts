import { reviewInboxItems as items, reviewArtifacts, reviewEvents, reviewRevisions, sessionLifecycleCommands } from '@kortix/db';
import { and, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { artifactSight, getArtifact, type Viewer } from '../artifacts/service';
import { db } from '../shared/db';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import { isUuid, uuidsIn } from '../shared/validate';
import type { ApprovalCaller } from './lib/approval-authority';
import type { ProjectReadView } from './lib/project-read-view';
import { resourceDeniersAtRefs, resourceScopeApplies } from './lib/project-resources';
import { fileRefs, hidden, ReviewError, type ReviewProject } from './review-v2-evidence';

export interface ReviewScope {
  loaded: ReviewProject;
  caller: ApprovalCaller;
  view: ProjectReadView;
  canAct: boolean;
  canReadFiles: boolean;
  readViewer: () => Promise<Viewer | null>;
}

export const humanCaller = ({ caller }: ReviewScope) => !caller.callerSessionId &&
  (caller.callerAuthType === 'supabase' || caller.callerCredentialKind === 'pat');

const querySchema = z.object({
  kind: z.enum(['output', 'change_request', 'connector', 'tool', 'question', 'permission']).optional(),
  risk: z.enum(['none','low','medium','high']).optional(),
  status: z.enum(['needs_you','waiting','done','dismissed','expired','open']).optional(),
  agent: z.string().trim().min(1).max(128).optional(),
  session_id: z.string().min(1).max(256).optional(),
  cursor: z.string().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

function cursorWhere(cursor?: string) {
  if (!cursor) return sql`true`;
  const [time, id, extra] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!time || !Number.isFinite(Date.parse(time)) || !id || !isUuid(id) || extra !== undefined)
    throw new ReviewError(400, 'Invalid review cursor');
  return sql`(updated_at, id) < (${time}::timestamptz, ${id}::uuid)`;
}

// Recheck the restricted references from every version before counts or paging.
// Pin the permission result to the checked revision so a concurrent submit cannot reuse it.
async function evidencePredicate(scope: ReviewScope, candidate: SQL) {
  if (!scope.canReadFiles) return sql`false`;
  const { loaded } = scope;
  const ctx = { row: loaded.row, projectId: loaded.row.projectId, actor: loaded.actor };
  const scoped = await resourceScopeApplies(ctx);
  const a = reviewArtifacts;
  const rows = await db.select({
    id: items.id, revision: items.currentRevision,
    part: sql<Record<string, unknown>>`${a.part} - 'text' - 'patch'`,
  }).from(items).innerJoin(a, eq(items.id, a.itemId))
    .where(and(candidate, eq(items.kind, 'output'), scoped ? undefined : sql`${a.part}->>'type' = 'kortix_doc'`));
  // The loader limits simultaneous git reads. Cover every distinct ref so that
  // an older authorized row cannot vanish after the 100th commit in a project.
  const refs = scoped ? [...new Set(rows.flatMap(r => fileRefs(r.part).map(f => f.ref)))] : [];
  const at = scoped ? await resourceDeniersAtRefs(ctx, refs, refs.length) : null;
  const visible = new Map<string, boolean>();
  const revisions: Record<string,number> = {};
  const blocked = new Set<string>();
  for (const { id, revision, part } of rows) {
    if (blocked.has(id)) continue;
    if (part.type === 'kortix_doc') {
      const docId = String(part.artifact_id);
      if (!visible.has(docId)) {
        const viewer = await scope.readViewer();
        const doc = viewer && await getArtifact(ctx.projectId, docId);
        visible.set(docId, Boolean(doc && viewer && await artifactSight(doc, viewer) === 'shown'));
      }
      if (!visible.get(docId)) blocked.add(id);
    } else if (at && fileRefs(part).some(f => at(f.ref)?.isDenied(f.path))) blocked.add(id);
    if (blocked.has(id)) delete revisions[id];
    else revisions[id] = revision;
  }
  const checked = sql`(${JSON.stringify(revisions)}::jsonb ->> ${items.id}::text) = ${items.currentRevision}::text`;
  if (scoped) return checked;
  return sql`(${checked} OR NOT EXISTS (select 1 from ${a} where ${a.itemId} = ${items.id} and ${a.part}->>'type' = 'kortix_doc'))`;
}

// A connector call without a launcher is assigned to eligible managers by
// approval-authority. Never treat the shared backend identity as its owner.
function assignedTo(scope: ReviewScope) {
  const manager = scope.caller.isManager && humanCaller(scope);
  return or(eq(items.reviewerId, scope.loaded.userId),
    manager ? sql`(${items.kind} = 'connector' AND ${items.reviewerId} IS NULL)` : undefined)!;
}

async function allowed(scope: ReviewScope, filter?: SQL) {
  const { loaded, view, caller } = scope;
  const uid = loaded.userId;
  const binding = caller.callerSessionId;
  const owned = binding ? eq(items.originSessionId, binding)
    : or(assignedTo(scope), eq(items.requesterId, uid));
  const project = and(eq(items.projectId, loaded.row.projectId), eq(items.accountId, loaded.row.accountId),
    filter, owned, view.where(items.originSessionId, items.requesterId))!;
  const evidence = await evidencePredicate(scope, project);
  const guards = [project, or(sql`${items.kind} <> 'output'`, evidence)];
  if (!view.full) {
    const refs = await db.select({ id: items.id, rev: items.currentRevision,
      head: sql<string>`${items.mainVisual}->>'head_branch'`, base: sql<string>`${items.mainVisual}->>'base_branch'` })
      .from(items).where(and(project, eq(items.kind, 'change_request')));
    const ids = refs.flatMap(r => uuidsIn([r.head,r.base].join(' ')));
    const visible = await view.visibleSessionIds([...new Set(ids)]);
    const safe = Object.fromEntries(refs.filter(r => uuidsIn([r.head,r.base].join(' ')).every(id => visible.has(id)))
      .map(r => [r.id, r.rev]));
    guards.push(sql`(${items.kind} <> 'change_request' OR (${JSON.stringify(safe)}::jsonb ->> ${items.id}::text) = ${items.currentRevision}::text)`);
  }
  return and(...guards)!;
}

function statusSql(scope: ReviewScope) {
  return sql<string>`case when ${items.phase} in ('done','dismissed','expired') then ${items.phase}
    when ${items.expiresAt} <= now() then 'expired'
    when ${items.phase} = 'human_review' and ${assignedTo(scope)}
      and ${scope.canAct && humanCaller(scope)} then 'needs_you'
    else 'waiting' end`;
}

export async function reviewInbox(scopes: ReviewScope[], input: unknown) {
  const result = querySchema.safeParse(input);
  if (!result.success) throw new ReviewError(400, 'Invalid inbox filter');
  const q = result.data;
  const after = cursorWhere(q.cursor);
  const queries = await mapWithConcurrency(scopes, 4, async scope => {
    const where = await allowed(scope, and(
      q.kind && eq(items.kind, q.kind), q.risk && eq(items.risk, q.risk),
      q.agent ? eq(items.originAgent, q.agent) : undefined,
      q.session_id ? eq(items.originSessionId, q.session_id) : undefined,
    ));
    return sql`select id, project_id, kind, source_key, ask,
      main_visual - 'head_branch' - 'base_branch' as main_visual,
      phase, outcome, risk, current_revision, origin_agent, origin_session_id,
      reviewer_id, reviewer_agent, created_at, updated_at, expires_at, ${statusSql(scope)} as status
      from ${items} where ${where}`;
  });
  if (!queries.length) return { items: [], counts: { needs_you: 0, waiting: 0, done: 0, by_agent: {}, by_session: {} }, next_cursor: null };
  const tab = !q.status || q.status === 'open' ? sql`status in ('needs_you','waiting')`
    : q.status === 'done' ? sql`status in ('done','dismissed','expired')` : sql`status = ${q.status}`;
  type Row = { page: {id:string;updated_at:string}[]; counts: Record<string,unknown> };
  const [row] = await db.execute<Row>(sql`
    with visible as materialized (${sql.join(queries, sql` union all `)}),
    page as (select * from visible where ${tab} and ${after} order by updated_at desc, id desc limit ${q.limit + 1})
    select coalesce((select jsonb_agg(page order by updated_at desc,id desc) from page),'[]'::jsonb) as page,
      jsonb_build_object('needs_you',count(*) filter(where status='needs_you'),
        'waiting',count(*) filter(where status='waiting'),
        'done',count(*) filter(where status in ('done','expired','dismissed')),
        'by_agent',coalesce((select jsonb_object_agg(k,n) from (select origin_agent k,count(*) n from visible
          where status='needs_you' group by origin_agent) x),'{}'::jsonb),
        'by_session',coalesce((select jsonb_object_agg(k,n) from (select origin_session_id k,count(*) n from visible
          where status='needs_you' and origin_session_id is not null group by origin_session_id) x),'{}'::jsonb)
      ) counts from visible`);
  const page = row!.page.slice(0, q.limit);
  const last = page.at(-1);
  return { items: page, counts: row!.counts,
    next_cursor: last && row!.page.length > q.limit ? Buffer.from(last.updated_at + '|' + last.id).toString('base64url') : null };
}

export async function reviewDetail(scope: ReviewScope, id: string, revision?: number) {
  if (!isUuid(id)) throw hidden();
  const where = await allowed(scope, eq(items.id, id));
  const [row] = await db.select({ item: items, status: statusSql(scope) }).from(items).where(where);
  if (!row) throw hidden();
  const i = row.item;
  const version = revision ?? i.currentRevision;
  if (version < 1 || version > i.currentRevision || !Number.isSafeInteger(version)) throw hidden();
  const parts = await db.select({ part: reviewArtifacts.part }).from(reviewArtifacts)
    .where(and(eq(reviewArtifacts.itemId, id), eq(reviewArtifacts.revision, version))).orderBy(reviewArtifacts.ordinal);
  const e = reviewEvents;
  const c = sessionLifecycleCommands;
  const events = await db.select({
    id: e.id, event_type: e.eventType, revision: e.revision, body: e.body, actor_id: e.actorId, actor_agent: e.actorAgent,
    created_at: e.createdAt, delivery: sql<string | null>`case when ${c.status} = 'succeeded' and ${c.result}->>'status' = 'delivered'
      then 'delivered' when ${c.status} = 'succeeded' and ${c.result}->>'status' = 'skipped'
      then 'skipped' else ${c.status}::text end`,
  }).from(e).leftJoin(c, and(eq(c.projectId, i.projectId), sql`${c.commandId}::text = ${e.deliveryId}`))
    .where(and(eq(e.itemId, id), sql`${e.revision} <= ${i.currentRevision}`)).orderBy(desc(e.createdAt), desc(e.id)).limit(100);
  const [historical] = version === i.currentRevision ? [] :
    await db.select({ ask: reviewRevisions.ask }).from(reviewRevisions)
      .where(and(eq(reviewRevisions.itemId,id), eq(reviewRevisions.revision,version)));
  const visual = { ...(historical ? parts.find(p => p.part.main)?.part ?? parts[0]?.part : i.mainVisual) };
  delete visual.head_branch;
  delete visual.base_branch;
  return {
    id, project_id: i.projectId, kind: i.kind, source_key: i.sourceKey, ask: historical?.ask ?? i.ask, main_visual: visual,
    status: row.status, phase: i.phase, risk: i.risk, current_revision: i.currentRevision, revision: version,
    origin_agent: i.originAgent, origin_session_id: i.originSessionId, reviewer_id: i.reviewerId, reviewer_agent: i.reviewerAgent,
    created_at: i.createdAt, updated_at: i.updatedAt, expires_at: i.expiresAt, outcome: i.outcome,
    parts: parts.map(p => p.part), events: events.reverse(),
  };
}
