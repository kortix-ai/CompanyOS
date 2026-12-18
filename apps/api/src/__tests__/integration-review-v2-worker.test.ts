import { expect, test } from 'bun:test';
import {
  accountMembers, accounts, agentProfiles, jobQueue, projects, projectSessions, reviewArtifacts,
  reviewEvents, reviewInboxItems, reviewRevisions, sessionLifecycleCommands,
} from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db, withDbTransaction } from '../shared/db';
import { JobDeferred } from '../shared/job-queue';
import { executeQueuedContinue } from '../projects/session-lifecycle/queued-continue';
import {
  enqueueReviewV2Agent, enqueueReviewV2Decision, resolveReviewV2Policy, runReviewV2Job,
} from '../projects/review-v2-worker';
import { insertIntoView } from './helpers/compat-views';

// Use the durable queue rows from this transaction only. Never claim another
// worker's job or commit a prompt to a real session.
async function isolated(check: (source: {
  accountId: string; projectId: string; sessionId: string; requesterId: string; originAgent: string;
}) => Promise<void>) {
  const rollback = new Error('roll back synthetic fixtures');
  try {
    await withDbTransaction(async () => {
      const accountId = crypto.randomUUID();
      const projectId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const requesterId = crypto.randomUUID();
      const originAgent = 'mykortix';
      await db.insert(accounts).values({ accountId, name: 'Review worker' });
      await insertIntoView(db, accountMembers, [{ userId: requesterId, accountId, accountRole: 'owner' }]);
      await db.insert(projects).values({
        accountId, projectId, name: 'Review worker', repoUrl: 'https://example.test/reviews.git',
        metadata: { experimental: { review_v2: true } },
      });
      await db.insert(projectSessions).values({
        accountId, projectId, sessionId, createdBy: requesterId, branchName: 'review', agentName: originAgent,
        initiatorType: 'member', initiatorId: requesterId, origin: 'user', visibility: 'private',
      });
      await check({ accountId, projectId, sessionId, requesterId, originAgent });
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

test('review policy requires independent approval and preserves human holds for nominated reviewers', () => isolated(async source => {
  const { projectId, originAgent, sessionId } = source;
  const human = { phase: 'human_review', reviewerAgent: null, requireHuman: true } as const;
  expect(await resolveReviewV2Policy(source)).toEqual(human);
  expect(await resolveReviewV2Policy({ ...source, reviewerAgent: 'meta' })).toEqual(human);
  const named = { phase: 'agent_review', reviewerAgent: 'editor', requireHuman: true } as const;
  expect(await resolveReviewV2Policy({ ...source, reviewerAgent: 'editor', requireHuman: false })).toEqual(named);
  await db.insert(agentProfiles).values({
    projectId, agentName: originAgent,
    reviewPolicy: { mode: 'agent', reviewer: 'editor', workflows: { scheduled: { mode: 'human' } } },
  });
  expect(await resolveReviewV2Policy({ ...source, reviewerAgent: 'other' })).toEqual({ ...named, requireHuman: false });
  expect(await resolveReviewV2Policy({ ...source, requireHuman: true })).toEqual(named);
  expect(await resolveReviewV2Policy({ ...source, originAgent: 'other' })).toEqual(human);
  await db.update(projectSessions).set({ initiatorType: 'trigger', initiatorId: 'scheduled' })
    .where(eq(projectSessions.sessionId, sessionId));
  expect(await resolveReviewV2Policy(source)).toEqual(human);
}));

test('retrying a stale or incomplete review never delivers an approval or repeats a handoff', () => isolated(async source => {
  const { accountId, projectId, sessionId, requesterId, originAgent } = source;
  for (const limit of [false, true]) {
    const itemId = crypto.randomUUID();
    const ask = 'Is this image ready?';
    const revision = limit ? 4 : 2;
    const reviewerAgent = 'kortix-reviewer';
    await db.insert(reviewInboxItems).values({
      id: itemId, accountId, projectId, requesterId, originAgent, originSessionId: sessionId,
      reviewerId: requesterId, reviewerAgent, kind: 'output', phase: 'agent_review', mainVisual: { type: 'image' },
      currentRevision: revision, ask, sourceKey: itemId, subjectKey: itemId, risk: 'low', requireHuman: false,
    });
    for (let n = 1; n <= revision; n++) {
      await db.insert(reviewRevisions).values({ itemId, revision: n, ask });
      if (n < revision && limit) {
        await db.insert(reviewEvents).values({ itemId, revision: n, eventType: 'changes', actorAgent: reviewerAgent });
      }
    }
    await db.insert(reviewArtifacts).values({ itemId, revision, ordinal: 0, part: { type: 'unsupported' } });
    const history = () => db.select().from(reviewEvents)
      .where(and(eq(reviewEvents.itemId, itemId), eq(reviewEvents.revision, revision)));
    await enqueueReviewV2Agent(db, itemId, revision);
    await enqueueReviewV2Agent(db, itemId, revision);
    const jobs = await db.select().from(jobQueue)
      .where(and(eq(jobQueue.queue, 'review-output'), eq(jobQueue.jobKey, `${itemId}:${revision}`)));
    expect(jobs).toHaveLength(1);
    await runReviewV2Job({ payload: { itemId, revision: revision - 1 } });
    expect(await history()).toHaveLength(0);
    await db.update(projects).set({ metadata: {} }).where(eq(projects.projectId, projectId));
    await expect(runReviewV2Job(jobs[0]!)).rejects.toBeInstanceOf(JobDeferred);
    await db.update(projects).set({ metadata: { experimental: { review_v2: true } } }).where(eq(projects.projectId, projectId));
    await runReviewV2Job(jobs[0]!);
    await runReviewV2Job(jobs[0]!);
    const [item] = await db.select().from(reviewInboxItems).where(eq(reviewInboxItems.id, itemId));
    expect(item).toMatchObject({ phase: 'human_review', outcome: null, reviewerAgent: null, currentRevision: revision });
    const events = await history();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: 'escalate', deliveryId: null, actorAgent: reviewerAgent });
    expect(events[0]?.body).toContain(limit ? 'Three correction rounds' : 'could not verify');
  }
  expect(await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, projectId)))
    .toHaveLength(0);
}));

test('decision delivery pins the event and requires permission to prompt the original private session', () => isolated(async source => {
  const { requesterId, sessionId } = source;
  const eventId = crypto.randomUUID();
  const delivery = { ...source, itemId: crypto.randomUUID(), revision: 2, eventId, verdict: 'changes', feedback: 'Correct the price.' };
  await expect(enqueueReviewV2Decision(db, { ...delivery, actorId: crypto.randomUUID() })).rejects.toMatchObject({ status: 403 });
  const commandId = await enqueueReviewV2Decision(db, { ...delivery, actorId: requesterId });
  const commands = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({
    commandId, idempotencyKey: 'review-output:' + eventId, actorUserId: requesterId, status: 'queued',
  });
  expect(JSON.stringify(commands[0]?.payload)).toContain('Correct the price.');
}));

test('a queued decision for a superseded version is skipped without posting to the session', () => isolated(async source => {
  const { projectId, accountId, requesterId, originAgent, sessionId } = source;
  const itemId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const ask = 'Review the corrected image.';
  await db.insert(reviewInboxItems).values({
    id: itemId, projectId, accountId, requesterId, originAgent, originSessionId: sessionId,
    reviewerId: requesterId, kind: 'output', phase: 'human_review', mainVisual: { type: 'image' },
    currentRevision: 2, ask, sourceKey: itemId, subjectKey: itemId,
  });
  await db.insert(reviewRevisions).values([{ itemId, revision: 1, ask }, { itemId, revision: 2, ask }]);
  const commandId = await enqueueReviewV2Decision(db, {
    ...source, actorId: requesterId, itemId, eventId, revision: 1, verdict: 'changes', feedback: 'Correct the price.',
  });
  await db.insert(reviewEvents).values({
    id: eventId, itemId, revision: 1, eventType: 'changes', deliveryId: commandId, actorAgent: 'kortix-reviewer',
  });
  const filter = eq(sessionLifecycleCommands.commandId, commandId);
  // Simulate a claim on just this uncommitted command. Do not drain the live queue.
  const [claim] = await db.update(sessionLifecycleCommands).set({ status: 'running', lockedBy: 'test-worker' })
    .where(filter).returning();
  await executeQueuedContinue(claim!);
  const [settled] = await db.select().from(sessionLifecycleCommands).where(filter);
  expect(settled).toMatchObject({
    status: 'succeeded', result: { status: 'skipped', reason: 'stale_review' }, lockedBy: null,
  });
}));
