/**
 * Integration test (real local PostgreSQL, the real routes and the real sandbox
 * proxy; only the provider's address lookup points at a local fake box):
 * account session oversight reads the chat only.
 *
 * An account admin with "admins see all sessions" on reaches another person's
 * private session through oversight. The admin reads the session, its messages
 * and its queued prompts. The admin starts no turn, reaches no box (the proxy,
 * the session's folders) and changes nobody's reach (sharing): each answers
 * 403, the REST routes with `session_read_only`. A content-free admin action
 * (rename) works as before. The creator keeps full access.
 *
 * A private Space: oversight sees it but neither shares it (which would open
 * every session in it to the admin) nor writes the instructions its sessions
 * read at every turn. Its creator does both.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/** The fake box: counts the requests that reach it. */
const boxHits: string[] = [];
const box = Bun.serve({
  port: 0,
  fetch: (req) => {
    boxHits.push(new URL(req.url).pathname);
    return Response.json([{ name: 'a.txt', type: 'file' }]);
  },
});

const realProviders = await import('../platform/providers');
mock.module('../platform/providers', () => ({
  ...realProviders,
  getProvider: (name: string) => ({
    name,
    ingressCacheTtlMs: 5 * 60 * 1000,
    routeIngress: (request: { port: number }) => ({ effectivePort: request.port }),
    resolveIngress: async () => ({ url: `http://127.0.0.1:${box.port}`, headers: {} }),
  }),
}));

const { accountMembers, accounts, projectSessionGroups, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { eq, sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { db } = await import('../shared/db');
const { invalidateSessionOversight } = await import('../iam/session-oversight');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');

const run = crypto.randomUUID().slice(0, 8);
const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const CREATOR = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const USERS = [CREATOR, ADMIN];
const SESSION = crypto.randomUUID();
const SPACE = crypto.randomUUID();
const EXTERNAL_ID = `sbx_oversight_${run}`;
const keys = { creator: '', admin: '' };
const minted: string[] = [];

const rest = (method: string, path: string, secret: string, body?: unknown) => call(method, `/sessions/${SESSION}${path}`, secret, body);

async function call(method: string, path: string, secret: string, body?: unknown) {
  const res = await app.request(`/v1/projects/${PROJECT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

/** A box request through the user-facing proxy; returns its status and the box requests it caused. */
async function proxied(secret: string) {
  const before = boxHits.length;
  const res = await app.request(`/v1/p/${EXTERNAL_ID}/8000/file?path=/workspace`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  await res.arrayBuffer();
  return { status: res.status, boxRequests: boxHits.length - before };
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: `oversight-${run}`, adminsSeeAllSessions: true });
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: CREATOR, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
    { userId: ADMIN, accountId: ACCOUNT, accountRole: 'admin' as const, isSuperAdmin: false },
  ]);
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: `oversight-${run}`,
    repoUrl: 'https://example.test/oversight.git',
    metadata: { experimental: { session_groups: true } },
  });
  await db.insert(projectSessionGroups).values({
    groupId: SPACE,
    accountId: ACCOUNT,
    projectId: PROJECT,
    name: `creator space ${run}`,
    position: 0,
    visibility: 'private',
    createdBy: CREATOR,
  });
  await db.insert(projectSessions).values({
    sessionId: SESSION,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: `session/${SESSION}`,
    agentName: 'kortix',
    createdBy: CREATOR,
    visibility: 'private',
    status: 'running',
    metadata: { name: 'creator plan' },
  });
  await db.insert(sessionSandboxes).values({
    sandboxId: crypto.randomUUID(),
    sessionId: SESSION,
    accountId: ACCOUNT,
    projectId: PROJECT,
    externalId: EXTERNAL_ID,
    provider: 'platinum',
    status: 'active',
    baseUrl: `http://127.0.0.1:${box.port}`,
    config: { serviceKey: `sk_oversight_${run}` },
    deadlineAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  for (const [who, userId] of [['creator', CREATOR], ['admin', ADMIN]] as const) {
    const token = await createAccountToken({ accountId: ACCOUNT, userId, projectId: PROJECT, name: `oversight-${run}` });
    keys[who] = token.secretKey;
    minted.push(token.tokenId);
  }
  invalidateSessionOversight();
});

afterAll(async () => {
  box.stop(true);
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  mock.restore();
});

describe('account session oversight reads the chat only', () => {
  test('the admin reads the session, its message authors, its queued prompts and its log (200, or the log\'s own 404)', async () => {
    expect((await rest('GET', '', keys.admin)).status).toBe(200);
    expect((await rest('GET', '/message-authors', keys.admin)).status).toBe(200);
    expect((await rest('GET', '/prompts', keys.admin)).status).toBe(200);
    // No log is stored yet: the read gate passed, and the log route names why it has nothing.
    const log = await rest('GET', '/log', keys.admin);
    expect(log.status).toBe(404);
    expect(log.body.code).toBe('session_log_missing');
  });

  test('the admin starts no turn: a prompt answers 403 session_read_only', async () => {
    const res = await rest('POST', '/prompts', keys.admin, {});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('session_read_only');
  });

  test('the admin reaches no box: the proxy answers 403 and the box gets no request', async () => {
    expect(await proxied(keys.admin)).toEqual({ status: 403, boxRequests: 0 });
  });

  test("the admin reads none of the session's folders: 403 session_read_only", async () => {
    const res = await rest('GET', '/drives', keys.admin);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('session_read_only');
  });

  test('the admin changes nobody\'s reach: sharing answers 403 session_read_only and the session stays private', async () => {
    const res = await rest('PUT', '/sharing', keys.admin, { mode: 'project' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('session_read_only');
    const [row] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, SESSION));
    expect(row?.visibility).toBe('private');
  });

  test('the admin keeps a content-free action: a rename answers 200', async () => {
    expect((await rest('PATCH', '', keys.admin, { name: 'renamed by admin' })).status).toBe(200);
  });

  test('the creator keeps full access: the session, its folders and its box', async () => {
    expect((await rest('GET', '', keys.creator)).status).toBe(200);
    expect((await rest('GET', '/drives', keys.creator)).status).toBe(200);
    expect(await proxied(keys.creator)).toEqual({ status: 200, boxRequests: 1 });
  });
});

describe("a private Space under account session oversight", () => {
  const spaceVisibility = async () =>
    (await db.select({ visibility: projectSessionGroups.visibility }).from(projectSessionGroups).where(eq(projectSessionGroups.groupId, SPACE)))[0]?.visibility;

  test('the admin cannot share it: 403 group_manage_forbidden, and it stays private', async () => {
    const res = await call('PUT', `/session-groups/${SPACE}/sharing`, keys.admin, { visibility: 'project' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('group_manage_forbidden');
    expect(await spaceVisibility()).toBe('private');
  });

  test('the admin cannot write the instructions its sessions read: 403 group_manage_forbidden', async () => {
    const res = await call('PATCH', `/session-groups/${SPACE}`, keys.admin, { instructions: 'admin instructions' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('group_manage_forbidden');
  });

  test('its creator writes the instructions and shares it (200)', async () => {
    expect((await call('PATCH', `/session-groups/${SPACE}`, keys.creator, { instructions: 'creator instructions' })).status).toBe(200);
    expect((await call('PUT', `/session-groups/${SPACE}/sharing`, keys.creator, { visibility: 'project' })).status).toBe(200);
    expect(await spaceVisibility()).toBe('project');
  });
});
