/**
 * A person approves a Kortix operation only when they may run it themselves
 * (real Postgres, in-process app). Two checks: the decision asks for the
 * operation's own action; the run of the approved call asks the approver for
 * every permission the call needs. Denying needs no such permission.
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { accountMembers, connectorCalls, connectorHeldCalls, projectMembers, projectSessions, sessionSandboxes, type AgentGrant } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { applyAdminOverride } from '../billing/services/account-write-owner';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { browserSession } from './helpers/browser-session';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const grants = await import('../projects/lib/session-token-grant');
mock.module('../projects/lib/session-token-grant', () => ({
  ...grants,
  reconcileStoredSessionAgentGrant: async (input: { storedGrant?: AgentGrant | null }) => input.storedGrant ?? null,
}));
const { app } = await import('../app');
const { decideChatApproval } = await import('../channels/core/approval-decision');
const { linkChatIdentity } = await import('../channels/core/identity');
const { runHeldCall } = await import('../connectors/held-call-run');
const { ensurePlatformConnectors } = await import('../connectors/kortix-agent/ensure');
const { actorForToken, authorize } = await import('../iam');

const WORKER: AgentGrant = { agent: 'worker', permissions: 'all', connectors: 'all' };
const seeded: SeededProject[] = [];
const browsers: Array<Awaited<ReturnType<typeof browserSession>>> = [];

beforeAll(() => void localTestDatabaseUrl());
afterAll(async () => {
  await removeSeeded(seeded);
  for (const browser of browsers.reverse()) await browser.dispose();
});

/** A workspace with an owner, and a member who launched a session of the `worker` agent. */
async function fixture(label: string) {
  const workspace = await seedProject(label);
  seeded.push(workspace);
  const { project_id: project, account_id: account } = workspace;
  // Groups are an enterprise feature: the approved call runs to the end.
  await applyAdminOverride(account, { tier: 'enterprise' }, { action: 'test.enterprise_plan.set' });
  const person = async (accountRole: 'owner' | 'member') => {
    const userId = crypto.randomUUID();
    const browser = await browserSession(userId);
    browsers.push(browser);
    await insertIntoView(db, accountMembers, { userId, accountId: account, accountRole, isSuperAdmin: false });
    if (accountRole === 'member') await insertIntoView(db, projectMembers, { userId, accountId: account, projectId: project, projectRole: 'member' });
    return { userId, token: browser.token };
  };
  const owner = await person('owner');
  const member = await person('member');
  const session = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId: session, accountId: account, projectId: project, branchName: session, createdBy: member.userId, status: 'running', origin: 'user', initiatorType: 'member', initiatorId: member.userId });
  await db.insert(sessionSandboxes).values({ sandboxId: session, sessionId: session, accountId: account, projectId: project, status: 'active' });
  const serviceAccountId = await ensureAgentServiceAccount({ accountId: account, projectId: project, agentName: 'worker' });
  const agent = await createAccountToken({ accountId: account, projectId: project, userId: member.userId, sessionId: session, name: label, onBehalfOfUserId: member.userId, agentGrant: WORKER, serviceAccountId });
  await ensurePlatformConnectors(project, ['kortix']);
  return { project, account, owner, member, session, agent };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const request = (method: string, path: string, token: string, body?: unknown) =>
  app.request(`/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const createGroup = (f: Fixture, name: string) => request('POST', `/workspaces/${f.project}/iam/groups`, f.agent.secretKey, { name });
const decide = (f: Fixture, id: string, token: string, decision: 'approve' | 'deny') => request('POST', `/workspaces/${f.project}/approvals/${id}`, token, { decision });
const statusOf = async (id: string) => (await db.select({ s: connectorCalls.status }).from(connectorCalls).where(eq(connectorCalls.executionId, id)))[0]?.s;

async function held(response: Response): Promise<string> {
  const body = await response.json();
  expect({ status: response.status, body }).toMatchObject({ status: 202, body: { status: 'pending_approval' } });
  return body.execution_id;
}

test('the launcher cannot approve an operation they may not run; the call stays open for someone who may', async () => {
  const f = await fixture('approver-permission');
  const id = await held(await createGroup(f, 'finance'));
  const refused = await decide(f, id, f.member.token, 'approve');
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: 'APPROVER_LACKS_PERMISSION', action: 'workspace.group.create' });
  expect(await statusOf(id)).toBe('pending_approval');

  const bulk = await request('POST', `/workspaces/${f.project}/review/bulk`, f.member.token, { ids: [`call:${id}`], verdict: 'approve' });
  expect(await statusOf(id)).toBe('pending_approval');
  expect(await bulk.json()).toMatchObject({ results: [{ ok: false, code: 'forbidden' }] });

  expect((await decide(f, id, f.owner.token, 'approve')).status).toBe(200);
  await runHeldCall(id);
  const [run] = await db.select({ state: connectorHeldCalls.state }).from(connectorHeldCalls).where(eq(connectorHeldCalls.executionId, id));
  expect(run?.state).toBe('ok');
}, 30_000);

test('the launcher may still deny it', async () => {
  const f = await fixture('approver-deny');
  const id = await held(await createGroup(f, 'finance'));
  expect((await decide(f, id, f.member.token, 'deny')).status).toBe(200);
  expect(await statusOf(id)).toBe('denied');
}, 30_000);

test('a decision pressed in chat follows the same rule', async () => {
  const f = await fixture('approver-chat');
  const id = await held(await createGroup(f, 'finance'));
  const press = async (userId: string, decision: 'approve' | 'deny') => {
    const user = { platform: 'slack' as const, workspaceId: `T${f.project}`, platformUserId: `U${userId}` };
    await linkChatIdentity(user, userId, { mfaVerified: true });
    return decideChatApproval({ user, projectId: f.project, sessionId: f.session, executionId: id, decision, note: '' });
  };
  expect(await press(f.member.userId, 'approve')).toMatchObject({ refusal: expect.stringContaining('group.create') });
  expect(await statusOf(id)).toBe('pending_approval');
  expect(await press(f.owner.userId, 'approve')).toMatchObject({ running: true });
}, 30_000);

test('the run of an approved call never exceeds its approver', async () => {
  const f = await fixture('approver-run');
  const verdict = async (approvedBy: string | null, action: string) => {
    const executionId = crypto.randomUUID();
    await db.insert(connectorCalls).values({ executionId, accountId: f.account, projectId: f.project, sessionId: f.session, actingUserId: f.member.userId, actionPath: 'kortix.iam.groups.create', status: 'approved', risk: 'write', approvedBy, resolvedAt: new Date() });
    const actor = await actorForToken(f.member.userId, f.account, f.agent.tokenId, { sessionId: f.session, ctx: { approvedExecutionId: executionId } });
    return authorize(actor, action);
  };
  expect(await verdict(f.owner.userId, 'group.create')).toMatchObject({ allowed: true });
  expect(await verdict(f.member.userId, 'group.create')).toMatchObject({ allowed: false, reason: 'approver_insufficient' });
  expect(await verdict(null, 'group.create')).toMatchObject({ allowed: false, reason: 'approver_insufficient' });
  // Without an approval the agent's own authority decides, as before.
  const plain = await actorForToken(f.member.userId, f.account, f.agent.tokenId, { sessionId: f.session });
  expect(await authorize(plain, 'group.create')).toMatchObject({ allowed: true });
}, 30_000);
