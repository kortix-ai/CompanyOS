import { createHash, randomUUID } from 'node:crypto';
import {
  reviewArtifacts, reviewEvents, reviewIdempotency as requests,
  reviewInboxItems as items, reviewRevisions,
} from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { actorForUser } from '../iam/actor';
import { mayPromptSessions } from '../notifications/access';
import { db, withDbTransaction } from '../shared/db';
import { projectsView as projects } from '../workspaces/rows';
import { loadVisibleSession, sessionIsTombstoned } from './lib/session-visibility';
import { hidden, partSchema, pinEvidence, reviewerCanReadEvidence, ReviewError } from './review-v2-evidence';
import { humanCaller, reviewDetail, type ReviewScope } from './review-v2-inbox';
import { enqueueReviewV2Agent, enqueueReviewV2Decision, resolveReviewV2Policy } from './review-v2-worker';

const key = z.string().trim().min(1).max(160);
const revision = z.number().int().positive();
const submission = z.object({
  key, subject_key: key, kind: z.literal('output'),
  ask: z.string().min(1).max(200).refine(s => !!s.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(s)),
  origin_session_id: key.optional(), reviewer_id: z.string().uuid().optional(),
  reviewer_agent: key.optional(), require_human: z.boolean().optional(),
  parts: z.array(partSchema).min(1).max(12), main_index: z.number().int().nonnegative(),
  review_item_id: z.string().uuid().optional(), expected_revision: revision.optional(),
}).strict();
const action = z.object({
  key, expected_revision: revision,
  verdict: z.enum(['approve', 'changes', 'reject', 'dismiss', 'comment']),
  feedback: z.string().trim().min(1).max(4000).optional(),
}).strict();
const stale = () => new ReviewError(409, 'This review changed. Refresh before deciding.');
type Receipt = { itemId: string; revision: number; eventId: string };

function requestKey({ loaded, caller }: ReviewScope, input: { key: string }, operation: string) {
  const principal = JSON.stringify([loaded.userId, caller.callerCredentialKind, caller.callerSessionId]);
  const hash = createHash('sha256').update(JSON.stringify([operation, input])).digest('hex');
  return { projectId: loaded.row.projectId, principal, key: input.key, hash };
}

type RequestKey = ReturnType<typeof requestKey>;

async function existingReceipt({ projectId, principal, key, hash }: RequestKey): Promise<Receipt | undefined> {
  const [exists] = await db.select().from(requests).where(and(
    eq(requests.projectId, projectId), eq(requests.principal, principal), eq(requests.key, key),
  ));
  if (!exists) return;
  if (exists.hash !== hash) throw new ReviewError(409, 'This key belongs to another request.');
  return { eventId: exists.eventId, itemId: exists.itemId, revision: exists.revision };
}

async function responseFor(scope: ReviewScope, receipt: Receipt) {
  return { item: await reviewDetail(scope, receipt.itemId), receipt: {
    event_id: receipt.eventId, item_id: receipt.itemId, revision: receipt.revision,
  } };
}

// Serialize concurrent delivery of the same key. The open-subject unique
// index also protects submissions using different keys for the same work.
async function once(scope: ReviewScope, request: RequestKey, write: () => Promise<Receipt>) {
  const { projectId, principal, key } = request;
  const receipt = await withDbTransaction(async () => {
    const lock = JSON.stringify([projectId, principal, key]);
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    const [project] = await db.select({ metadata: projects.metadata }).from(projects)
      .where(eq(projects.projectId, projectId)).for('share');
    if (!project || !resolveFeatureFlag(project.metadata, 'review_v2')) throw hidden();
    const prior = await existingReceipt(request);
    if (prior) return prior;
    const saved = await write();
    await db.insert(requests).values({ ...request, ...saved });
    return saved;
  });
  return responseFor(scope, receipt);
}

export async function submitOutput(scope: ReviewScope, body: unknown) {
  const parsed = submission.safeParse(body);
  if (!parsed.success) throw new ReviewError(400, 'Provide a one-line ask, key, subject_key, parts and main_index.');
  const input = parsed.data;
  const main = input.parts[input.main_index];
  if (!main || !['image','video','capture'].includes(main.type))
    throw new ReviewError(400, 'Choose one main image, video or capture.');
  if (!!input.review_item_id !== !!input.expected_revision) throw new ReviewError(400, 'Resubmit with item ID and expected revision.');
  const { caller, loaded } = scope;
  const { row, userId } = loaded;
  const projectId = row.projectId;
  const sid = caller.callerSessionId ?? input.origin_session_id;
  if (!sid || (input.origin_session_id && input.origin_session_id !== sid) || !scope.canReadFiles) throw hidden();
  const seen = await loadVisibleSession(loaded, sid, null, caller.callerSessionId);
  if (!seen || sessionIsTombstoned(seen.row) || (!caller.callerSessionId && !seen.isOwner)) throw hidden();
  const session = seen.row;
  const agent = session.agentName;
  if (!agent) throw new ReviewError(400, 'The submission must come from an agent session.');
  const requester = session.initiatorType === 'member' ? session.initiatorId : session.createdBy;
  const reviewerId = input.reviewer_id ?? (session.initiatorType === 'member' ? requester : null);
  if (!requester || !reviewerId || (session.initiatorType === 'member' && requester !== reviewerId))
    throw new ReviewError(400, 'Use the requester or a named reviewer for scheduled work.');
  const reviewer = await loadVisibleSession({ row, userId: reviewerId, actor: actorForUser(reviewerId, row.accountId) }, sid, null, null);
  if (!reviewer || !(await mayPromptSessions(reviewerId, row.accountId, [sid])).has(sid)) throw hidden();
  // Replay from the committed revision, even if the live document changed.
  // responseFor rechecks historical access. The locked check in once covers races.
  const request = requestKey(scope, input, 'submit');
  const prior = await existingReceipt(request);
  if (prior) return responseFor(scope, prior);
  const parts = await pinEvidence(loaded, input.parts, scope.readViewer);
  if (!await reviewerCanReadEvidence(projectId, reviewerId, parts)) throw hidden();
  const risk = parts.some(p => p.type === 'diff' || p.type === 'kortix_doc') ? 'medium' : 'low';
  const policy = await resolveReviewV2Policy({ projectId, sessionId: sid, originAgent: agent, requesterId: requester,
    reviewerAgent: input.reviewer_agent, requireHuman: input.require_human || risk !== 'low' });
  const subjectKey = JSON.stringify([sid, input.subject_key]);
  const id = input.review_item_id ?? randomUUID();
  return once(scope, request, async () => {
    const number = (input.expected_revision ?? 0) + 1;
    const values = {
      ask: input.ask.trim(), currentRevision: number, mainVisual: parts[input.main_index]!, risk,
      phase: policy.phase, reviewerAgent: policy.reviewerAgent, requireHuman: policy.requireHuman || risk !== 'low',
      updatedAt: new Date(), expiresAt: risk === 'low' ? new Date(Date.now() + 7 * 86400000) : null,
    };
    if (input.review_item_id) {
      const [previous] = await db.select().from(items).where(and(eq(items.id, id),
        eq(items.kind,'output'), eq(items.projectId, projectId), eq(items.originSessionId, sid))).for('update');
      if (!previous || previous.originAgent !== agent || previous.requesterId !== requester) throw hidden();
      if (previous.phase !== 'changes_requested' || previous.currentRevision !== input.expected_revision ||
          previous.subjectKey !== subjectKey || previous.reviewerId !== reviewerId ||
          (previous.expiresAt && previous.expiresAt <= new Date())) throw stale();
      if (previous.requireHuman) values.requireHuman = true;
      await db.update(items).set(values).where(eq(items.id, id));
    } else {
      const inserted = await db.insert(items).values({
        id, projectId, accountId: row.accountId, kind: 'output', sourceKey: id, subjectKey,
        originAgent: agent, originSessionId: sid, requesterId: requester, reviewerId, ...values,
      }).onConflictDoNothing().returning({ id: items.id });
      if (!inserted.length) throw new ReviewError(409, 'An open review already exists. Resubmit its expected revision.');
    }
    await db.insert(reviewRevisions).values({ itemId: id, revision: number, ask: values.ask, createdBy: userId });
    await db.insert(reviewArtifacts).values(parts.map((part, ordinal) => ({ itemId: id, revision: number, ordinal, part: { ...part, main: ordinal === input.main_index } })));
    const eventId = randomUUID();
    await db.insert(reviewEvents).values({ id: eventId, itemId: id, revision: number, eventType: 'submitted',
      actorId: userId, actorAgent: agent });
    if (values.phase === 'agent_review') await enqueueReviewV2Agent(db, id, number);
    return { itemId: id, revision: number, eventId };
  });
}

export async function actOnOutput(scope: ReviewScope, id: string, body: unknown) {
  const parsed = action.safeParse(body);
  if (!parsed.success) throw new ReviewError(400, 'Provide a key, verdict and expected_revision.');
  const input = parsed.data;
  const { verdict, feedback, expected_revision: number } = input;
  if ((verdict === 'changes' || verdict === 'comment') && !feedback) throw new ReviewError(400, 'Add feedback.');
  if (!scope.canAct || !humanCaller(scope)) throw new ReviewError(403, 'Only an eligible person may decide.');
  const item = await reviewDetail(scope, id);
  if (item.kind !== 'output') throw new ReviewError(409, 'Decide this item through its source.');
  const { userId, row } = scope.loaded;
  const sessionId = item.origin_session_id;
  if (item.reviewer_id !== userId || !sessionId || !(await mayPromptSessions(userId, row.accountId, [sessionId])).has(sessionId))
    throw hidden();
  const session = await loadVisibleSession(scope.loaded, sessionId, null, null);
  if (!session || sessionIsTombstoned(session.row) || session.row.agentName !== item.origin_agent) throw hidden();
  return once(scope, requestKey(scope, input, 'act:' + id), async () => {
    const [current] = await db.select().from(items).where(and(eq(items.id,id),eq(items.projectId,row.projectId))).for('update');
    if (!current || current.phase !== 'human_review' || current.currentRevision !== number ||
        item.current_revision !== number || current.reviewerId !== userId ||
        (current.expiresAt && current.expiresAt <= new Date())) throw stale();
    const eventId = randomUUID();
    await db.insert(reviewEvents).values({ id: eventId, itemId: id, revision: number,
      actorId: userId, eventType: verdict, body: feedback });
    const phase = verdict === 'changes' ? 'changes_requested' : verdict === 'dismiss' ? 'dismissed' :
      verdict === 'comment' ? 'human_review' : 'done';
    const outcome = verdict === 'approve' ? 'approved' : verdict === 'reject' ? 'rejected' : null;
    await db.update(items).set({ phase, outcome, updatedAt: new Date() }).where(eq(items.id,id));
    if (verdict !== 'comment') {
      const deliveryId = await enqueueReviewV2Decision(db, {
        projectId: row.projectId, accountId: row.accountId, sessionId, originAgent: current.originAgent,
        actorId: userId, itemId: id, revision: number, eventId, verdict, feedback,
      });
      await db.update(reviewEvents).set({ deliveryId }).where(eq(reviewEvents.id,eventId));
    }
    return { eventId, itemId: id, revision: number };
  });
}
