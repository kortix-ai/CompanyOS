/**
 * DB suite: the member dimension of the cost summary, narrowed the way
 * GET /v1/usage/cost-summary narrows it for a caller who cannot read every
 * project. Member spend counts the projects the caller can read and the spend
 * that has no project (it belongs to no project the caller could be denied).
 * Every figure is a distinct power of two, so each sum names its rows.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, gatewayRequestLogs, projectSessions, projects, sandboxComputeSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';

import { getCostSummary } from './cost-rollups';
import { db } from './db';

const accountId = crypto.randomUUID();
const readable = crypto.randomUUID();
const unreadable = crypto.randomUUID();
const memberA = crypto.randomUUID();
const memberB = crypto.randomUUID();
const suffix = crypto.randomUUID().slice(0, 8);
const sessionReadable = `ses_readable_${suffix}`;
const sessionUnreadable = `ses_unreadable_${suffix}`;
// A compute session with no project_sessions row: compute with no project.
const sessionNoProject = `ses_no_project_${suffix}`;
const window = { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 60_000) };
const readableOnly = new Set([readable]);

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'Member narrowing workspace' });
  // Two active projects in one account: a legacy multi-project account (split pending).
  await db.insert(projects).values([
    { projectId: readable, accountId, name: 'Readable', repoUrl: 'https://example.test/readable.git', splitPending: true },
    { projectId: unreadable, accountId, name: 'Unreadable', repoUrl: 'https://example.test/unreadable.git', splitPending: true },
  ]);
  await db.insert(projectSessions).values([
    { sessionId: sessionReadable, projectId: readable, accountId, branchName: 'main', status: 'stopped' },
    { sessionId: sessionUnreadable, projectId: unreadable, accountId, branchName: 'main', status: 'stopped' },
  ]);
  const llm = (actorUserId: string, projectId: string | null, finalCost: string) => ({
    requestId: crypto.randomUUID(), accountId, projectId, actorUserId,
    requestedModel: 'test-model', resolvedModel: 'test-model', provider: 'test',
    status: 200, ok: true, billingMode: 'credits' as const, finalCost,
  });
  await db.insert(gatewayRequestLogs).values([
    llm(memberA, readable, '1'),
    llm(memberA, unreadable, '2'),
    llm(memberA, null, '4'),
    llm(memberB, readable, '64'),
    llm(memberB, unreadable, '128'),
  ]);
  const compute = (actorUserId: string, sessionId: string, costUsd: string) => ({
    accountId, sandboxId: crypto.randomUUID(), sessionId, actorUserId,
    cpuCores: 2, memoryGb: 4, diskGb: 10, state: 'finalized', costUsd,
  });
  await db.insert(sandboxComputeSessions).values([
    compute(memberA, sessionReadable, '8'),
    compute(memberA, sessionUnreadable, '16'),
    compute(memberA, sessionNoProject, '32'),
    compute(memberB, sessionReadable, '256'),
  ]);
});

afterAll(async () => {
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, accountId));
  await db.delete(gatewayRequestLogs).where(eq(gatewayRequestLogs.accountId, accountId));
  await db.delete(projectSessions).where(eq(projectSessions.accountId, accountId));
  await db.delete(projects).where(eq(projects.accountId, accountId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

const costs = (members: Array<{ user_id: string | null; cost: number }>) =>
  Object.fromEntries(members.map((row) => [row.user_id, row.cost]));

describe('cost summary member narrowing', () => {
  test('no narrowing (owner, admin): every member, all of their spend; totals whole', async () => {
    const summary = await getCostSummary({ accountId, window });
    expect(costs(summary.members)).toEqual({ [memberA]: 1 + 2 + 4 + 8 + 16 + 32, [memberB]: 64 + 128 + 256 });
    expect(summary.totals.total_cost).toBe(511);
  });

  test('a plain member: only their own row, counting LLM and compute on readable projects and with no project', async () => {
    const summary = await getCostSummary({ accountId, window, memberUserIds: new Set([memberA]), memberProjectIds: readableOnly });
    expect(costs(summary.members)).toEqual({ [memberA]: 1 + 4 + 8 + 32 });
    expect(new Set(summary.member_series.map((point) => point.user_id))).toEqual(new Set([memberA]));
    expect(summary.totals.total_cost).toBe(511);
  });

  test('member.read with a restricted project.read: every member, each counting only readable and no-project spend', async () => {
    const summary = await getCostSummary({ accountId, window, memberProjectIds: readableOnly });
    expect(costs(summary.members)).toEqual({ [memberA]: 1 + 4 + 8 + 32, [memberB]: 64 + 256 });
    expect(summary.totals.total_cost).toBe(511);
  });

  test('a member_id read narrows every figure: LLM and compute on readable projects and with no project', async () => {
    const summary = await getCostSummary({ accountId, window, memberId: memberA, memberProjectIds: readableOnly });
    expect(summary.totals.llm_cost).toBe(1 + 4);
    expect(summary.totals.compute_cost).toBe(8 + 32);
    expect(summary.totals.total_cost).toBe(45);
    expect(summary.previous.total_cost).toBe(0);
  });
});
