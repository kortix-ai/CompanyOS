/** A confirmed computer stop must settle its chat worker even when no turn-end frame arrives. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { agentChatRuns, agentChats } from '@kortix/db/schema';
import { eq } from 'drizzle-orm';
import { openThreadedAgentChat } from '../projects/lib/agent-bots/chat';
import { noteStoppedTurns } from '../projects/lib/agent-bots/messages';
import { loadChildRunCounts, recordAgentChatSessionRun } from '../projects/lib/agent-bots/runs';
import { settleThreadWorkerTurn } from '../projects/lib/agent-bots/threads';
import { readSessionsWorking } from '../projects/lib/session-working-read';
import { db } from '../shared/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
const STOPPED = crypto.randomUUID();
const RUNNING = crypto.randomUUID();
const NO_FRAME = crypto.randomUUID();
const COMPLETED = crypto.randomUUID();
let chatId = '';

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'chat-working-test' });
  await db.insert(projects).values({ splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'chat-working', repoUrl: 'file:///dev/null', metadata: { experimental: { kortix_v2_ux: true } } });
  const [chat] = await db.insert(agentChats).values({ projectId: PROJECT, agentName: 'mykortix', userId: PERSON }).returning();
  if (!chat) throw new Error('chat fixture missing');
  chatId = chat.chatId;
  for (const sessionId of [STOPPED, RUNNING, NO_FRAME, COMPLETED]) {
    await db.insert(projectSessions).values({ sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: sessionId, agentName: 'mykortix', status: 'running', createdBy: PERSON, visibility: 'private' });
    await recordAgentChatSessionRun({ chatId, sessionId, userId: PERSON, title: 'Synthetic task', threadRootId: crypto.randomUUID() });
  }
  for (const sessionId of [STOPPED, RUNNING]) {
    await db.insert(sessionSandboxes).values({
      sandboxId: sessionId, sessionId, projectId: PROJECT, accountId: ACCOUNT, status: 'active',
      metadata: { activeTurns: { [`turn-${sessionId}`]: { token: `turn-${sessionId}`, state: 'active', startedAtMs: Date.now() } } },
    });
  }
});

afterAll(async () => {
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

async function stateOf(sessionId: string) {
  const chat = await openThreadedAgentChat(PROJECT, PERSON, 'mykortix');
  return chat.workers?.find((worker) => worker.session_id === sessionId)?.status;
}

const counts = () => loadChildRunCounts([chatId]);

describe('My Kortix chat working lifecycle', () => {
  test('a running thread is working; a completed turn clears it without removing another running thread', async () => {
    expect(await stateOf(RUNNING)).toBe('running');
    expect((await readSessionsWorking([RUNNING])).get(RUNNING)?.state).toBe('working');
    expect((await counts()).find((run) => run.sessionId === RUNNING)?.running).toBe(true);
    await settleThreadWorkerTurn(COMPLETED, { promoted: false, failed: false, reply: 'Done.' });
    expect(await stateOf(COMPLETED)).toBe('done');
    expect((await counts()).some((run) => run.sessionId === COMPLETED && run.running)).toBe(false);
    expect(await stateOf(RUNNING)).toBe('running');
  });

  test('a stopped worker clears Working without its runtime end frame, also on a repeated stop and reopen', async () => {
    expect(await stateOf(STOPPED)).toBe('running');
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, STOPPED));
    await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sessionId, STOPPED));
    expect((await readSessionsWorking([STOPPED])).get(STOPPED)?.state).toBe('idle');
    const turn = { token: 'synthetic-stop', state: 'active', runtimeSessionId: 'runtime-stop', messageId: 'message-stop', startedAtMs: 1 };
    await noteStoppedTurns(STOPPED, { activeTurns: { 'synthetic-stop': turn } });
    expect(await stateOf(STOPPED)).toBe('done');
    expect((await counts()).some((run) => run.sessionId === STOPPED && run.running)).toBe(false);
    await noteStoppedTurns(STOPPED, { activeTurns: { 'synthetic-stop': turn } });
    expect(await stateOf(STOPPED)).toBe('done');
    expect(await stateOf(RUNNING)).toBe('running');
  });

  test('a stopped worker with no captured turn identity still settles its running row', async () => {
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, NO_FRAME));
    await noteStoppedTurns(NO_FRAME, {});
    expect(await stateOf(NO_FRAME)).toBe('done');
    expect(await stateOf(RUNNING)).toBe('running');
    const [run] = await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, NO_FRAME));
    expect(run?.finishedAt).toBeInstanceOf(Date);
  });
});
