/**
 * Integration test (real local DB, the assembled API over HTTP): an agent
 * opens an App by its own access, never by the access of the person it acts
 * for.
 *
 *   - `POST .../apps/:appId/access-session` from a governed agent session
 *     signs the link for the agent (its service account), with its session
 *     token, and the App gate judges that agent again when the link is used.
 *   - A restricted App shared with the person and not in the agent's `apps`
 *     grant is not the agent's: 403 with the request to make.
 *   - An App the agent created (owned by its service account) is the agent's:
 *     it reads it; the person it acted for does not see a private one.
 *   - A session a guest launched (AD88, Strix review 8): an App shared with the
 *     whole workspace stays closed through it, and an App shared with the agent
 *     opens only while the agent is shared with the guest by name.
 *     The App list and one App read hide what the gate refuses (Strix review 10).
 *   - The sign-in token route (`POST .../apps/:appId/token`, Strix review 9)
 *     judges the agent the session runs, as the App gate does: a session
 *     switched away from the agent that made a private App gets no token for
 *     it, and a restricted App whose allow-list names the running agent (AD90)
 *     gives one.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, appAccessGrants, appAgentAccessGrants, appDeployments, appLinks, apps, projects, projectSessionGrants, projectSessions, projectSpaceMembers, projectSpaces, sessionSandboxes, type AgentGrant } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

// Keep remote Git and session delivery inert, as the authorization matrix does.
// eslint-disable-next-line kortix-api/projects-surface -- Replace only the grant reconcile that reads Git.
const grants = await import('../projects/lib/session-token-grant');
mock.module('../projects/lib/session-token-grant', () => ({
  ...grants,
  reconcileStoredSessionAgentGrant: async (input: { storedGrant?: AgentGrant | null }) => input.storedGrant ?? null,
}));
// eslint-disable-next-line kortix-api/layers -- Integration test drives the assembled application over HTTP.
const { app } = await import('../app');
const { authorizeAppRequest } = await import('../apps/public-proxy-access');
const { appAccessibleToUser } = await import('../apps/access');
const assignments = await import('../iam/assignments');
const { clearAuthorizeCaches } = await import('../iam/authorize');

let workspace: SeededProject;
const PERSON = crypto.randomUUID();
const GUEST = crypto.randomUUID();
const GRANTED = `granted-${crypto.randomUUID().slice(0, 8)}`;
const PERSONS = `persons-${crypto.randomUUID().slice(0, 8)}`;
let agentSa = '';
let agentToken = '';
let agentTokenId = '';
let personToken = '';
const appIds: Record<string, string> = {};

async function seedApp(slug: string, accessMode: string, createdBy: string): Promise<string> {
  const appId = crypto.randomUUID();
  await db.insert(apps).values({
    appId, accountId: workspace.account_id, projectId: workspace.project_id, slug, name: slug,
    routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode, createdBy,
  });
  return appId;
}

const call = (method: string, path: string, token: string) =>
  app.request(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });

function accessPayload(url: string): Record<string, unknown> {
  const token = new URL(url).searchParams.get('__kortix_access') ?? '';
  return JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString());
}

beforeAll(async () => {
  workspace = await seedProject('app-agent-access-session');
  await db.execute(sql`insert into auth.users (id, email) values (${PERSON}::uuid, ${`${PERSON}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: workspace.account_id, userId: PERSON, accountRole: 'member' });
  personToken = (await createAccountToken({ accountId: workspace.account_id, userId: PERSON, name: 'person' })).secretKey;
  agentSa = await ensureAgentServiceAccount({ accountId: workspace.account_id, projectId: workspace.project_id, agentName: 'fixture-agent' });
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({
    sessionId, accountId: workspace.account_id, projectId: workspace.project_id, branchName: sessionId, createdBy: PERSON, status: 'running',
  });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
  const minted = await createAccountToken({
    accountId: workspace.account_id, projectId: workspace.project_id, userId: PERSON, sessionId, serviceAccountId: agentSa,
    onBehalfOfUserId: PERSON, name: 'agent session',
    agentGrant: { agent: 'fixture-agent', permissions: 'all', connectors: 'all', apps: [GRANTED] },
  });
  agentToken = minted.secretKey;
  agentTokenId = minted.tokenId;
  appIds.granted = await seedApp(GRANTED, 'restricted', crypto.randomUUID());
  appIds.persons = await seedApp(PERSONS, 'restricted', crypto.randomUUID());
  // The person may open PERSONS; the agent's grant does not name it.
  await db.insert(appAccessGrants).values({ appId: appIds.persons, principalType: 'member', principalId: PERSON });
  appIds.agentOwn = await seedApp(`own-${crypto.randomUUID().slice(0, 8)}`, 'private', agentSa);
});

afterAll(async () => {
  await removeSeeded([workspace]);
  await db.execute(sql`delete from auth.users where id in (${PERSON}::uuid, ${GUEST}::uuid)`);
});

describe('an App access link from an agent session', () => {
  test('an App in its own grant: the link names the agent and carries its session token', async () => {
    const response = await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.granted}/access-session`, agentToken);
    expect(response.status).toBe(200);
    const payload = accessPayload((await response.json()).url);
    expect(payload).toMatchObject({ kind: 'kortix', userId: agentSa, tid: agentTokenId });
    expect(payload.userId).not.toBe(PERSON);
  });

  test('the App gate redeems the agent link for the agent, then admits its cookie', async () => {
    const response = await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.granted}/access-session`, agentToken);
    const link = new URL((await response.json()).url);
    const [row] = await db.select().from(apps).where(eq(apps.appId, appIds.granted));
    const gateRow = { ...row!, accessPasswordHash: null };
    const redeemed = await authorizeAppRequest(new Request(link), link, gateRow);
    expect(redeemed?.status).toBe(303);
    const cookie = redeemed!.headers.get('set-cookie')!.split(';')[0]!;
    const next = new URL('/', link.origin);
    expect(await authorizeAppRequest(new Request(next, { headers: { cookie } }), next, gateRow)).toBeNull();
  });

  test("an App shared with the person and not with the agent is not the agent's: 403 with the request to make", async () => {
    const asAgent = await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.persons}/access-session`, agentToken);
    expect(asAgent.status).toBe(403);
    expect(await asAgent.json()).toMatchObject({
      code: 'agent_app_not_granted',
      request_access: { resource_type: 'app', resource_id: PERSONS, level: 'use' },
    });
    // The person still opens it with their own credential, signed for them.
    const asPerson = await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.persons}/access-session`, personToken);
    expect(asPerson.status).toBe(200);
    expect(accessPayload((await asPerson.json()).url)).toMatchObject({ userId: PERSON });
  });
});

describe('an App the agent owns', () => {
  test('the agent reads its own private App; the person it acted for does not see it', async () => {
    expect((await call('GET', `/v1/projects/${workspace.project_id}/apps/${appIds.agentOwn}`, agentToken)).status).toBe(200);
    expect((await call('GET', `/v1/projects/${workspace.project_id}/apps/${appIds.agentOwn}`, personToken)).status).toBe(404);
  });
});

describe('a session a guest launched (AD88, Strix review 8)', () => {
  let guestAgentToken = '';
  let wideAppId = '';
  const link = (appId: string) => call('POST', `/v1/projects/${workspace.project_id}/apps/${appId}/access-session`, guestAgentToken);

  beforeAll(async () => {
    await db.execute(sql`insert into auth.users (id, email) values (${GUEST}::uuid, ${`${GUEST}@example.test`})`);
    await insertIntoView(db, accountMembers, { accountId: workspace.account_id, userId: GUEST, accountRole: 'guest' });
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId, accountId: workspace.account_id, projectId: workspace.project_id, branchName: sessionId, createdBy: GUEST, status: 'running', agentName: 'fixture-agent',
    });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
    guestAgentToken = (
      await createAccountToken({
        accountId: workspace.account_id, projectId: workspace.project_id, userId: GUEST, sessionId, serviceAccountId: agentSa,
        onBehalfOfUserId: GUEST, name: 'guest agent session',
        agentGrant: { agent: 'fixture-agent', permissions: 'all', connectors: 'all', apps: [GRANTED] },
      })
    ).secretKey;
    wideAppId = await seedApp(`wide-${crypto.randomUUID().slice(0, 8)}`, 'project', crypto.randomUUID());
  });

  const read = (appId: string) => call('GET', `/v1/projects/${workspace.project_id}/apps/${appId}`, guestAgentToken);
  const listed = async () => {
    const res = await call('GET', `/v1/projects/${workspace.project_id}/apps`, guestAgentToken);
    expect(res.status).toBe(200);
    return new Set(((await res.json()) as { apps: Array<{ app_id: string }> }).apps.map((a) => a.app_id));
  };

  test('the agent is not shared with the guest: its session opens no App, the one in its grant included', async () => {
    // 404, not 403 (Strix review 10): no grant change would open these Apps to the session, so it has no request to make.
    expect((await link(appIds.granted!)).status).toBe(404);
    expect((await link(wideAppId)).status).toBe(404);
  });

  test('Strix review 10: before the share, the App list and one App read hide what the gate refuses (404, not listed)', async () => {
    expect((await read(wideAppId)).status).toBe(404);
    expect((await read(appIds.granted!)).status).toBe(404);
    const apps = await listed();
    expect(apps.has(wideAppId)).toBe(false);
    expect(apps.has(appIds.granted!)).toBe(false);
  });

  test('the agent shared with the guest by name: the App in its grant opens; the App shared with the workspace stays closed', async () => {
    await assignments.assignRole(assignments.SYSTEM_ACTOR, workspace.account_id, {
      principal: { type: 'user', id: GUEST },
      roleKey: 'agent-user',
      scope: { type: 'project', id: workspace.project_id },
      object: { type: 'agent', id: 'fixture-agent' },
    });
    clearAuthorizeCaches();
    const granted = await link(appIds.granted!);
    expect(granted.status).toBe(200);
    expect(accessPayload((await granted.json()).url)).toMatchObject({ userId: agentSa });
    expect((await link(wideAppId)).status).toBe(404);
    // Strix review 10: the list and one App read follow the gate.
    expect((await read(appIds.granted!)).status).toBe(200);
    expect((await read(wideAppId)).status).toBe(404);
    const apps = await listed();
    expect(apps.has(appIds.granted!)).toBe(true);
    expect(apps.has(wideAppId)).toBe(false);
  });
});

describe('the sign-in token route judges the agent the session runs (Strix review 9)', () => {
  let makerSa = '';
  let otherSa = '';
  const mintFor = async (serviceAccountId: string, agent: string) => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId, accountId: workspace.account_id, projectId: workspace.project_id, branchName: sessionId, createdBy: PERSON, status: 'running', agentName: agent,
    });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
    return (
      await createAccountToken({
        accountId: workspace.account_id, projectId: workspace.project_id, userId: PERSON, sessionId, serviceAccountId,
        onBehalfOfUserId: PERSON, name: 'token route session',
        agentGrant: { agent, permissions: 'all', connectors: 'all', apps: [] },
      })
    ).secretKey;
  };
  const token = (appId: string, secret: string) => call('POST', `/v1/projects/${workspace.project_id}/apps/${appId}/token`, secret);

  beforeAll(async () => {
    makerSa = await ensureAgentServiceAccount({ accountId: workspace.account_id, projectId: workspace.project_id, agentName: 'maker' });
    otherSa = await ensureAgentServiceAccount({ accountId: workspace.account_id, projectId: workspace.project_id, agentName: 'other' });
  });

  test("a session switched from the agent that made a private App to another agent gets no token for it (403), as at the App gate", async () => {
    const madeAppId = await seedApp(`made-${crypto.randomUUID().slice(0, 8)}`, 'private', makerSa);
    expect((await token(madeAppId, await mintFor(makerSa, 'maker'))).status).toBe(200);
    // Minted for maker; the session now runs `other` (its grant names `other`), the token keeps maker's service account.
    const switched = await mintFor(makerSa, 'other');
    // 404 since Strix review 11: the switched session does not see the App its old agent made, as its list does not.
    expect((await call('POST', `/v1/projects/${workspace.project_id}/apps/${madeAppId}/access-session`, switched)).status).toBe(404);
    expect((await token(madeAppId, switched)).status).toBe(404);
  });

  test('Strix review 11: a switched session neither lists nor reads the App its old agent made; the session of that agent does', async () => {
    const madeAppId = await seedApp(`made-${crypto.randomUUID().slice(0, 8)}`, 'private', makerSa);
    const listed = async (secret: string) => {
      const res = await call('GET', `/v1/projects/${workspace.project_id}/apps`, secret);
      expect(res.status).toBe(200);
      return ((await res.json()) as { apps: Array<{ app_id: string }> }).apps.map((a) => a.app_id);
    };
    const read = async (secret: string) => (await call('GET', `/v1/projects/${workspace.project_id}/apps/${madeAppId}`, secret)).status;
    const maker = await mintFor(makerSa, 'maker');
    expect(await listed(maker)).toContain(madeAppId);
    expect(await read(maker)).toBe(200);
    const switched = await mintFor(makerSa, 'other');
    expect(await listed(switched)).not.toContain(madeAppId);
    expect(await read(switched)).toBe(404);
  });

  test('Strix review 24: a switched session manages none of the Apps its old agent made: reading or changing the access policy answers 404; the session of that agent manages it', async () => {
    const madeAppId = await seedApp(`made-${crypto.randomUUID().slice(0, 8)}`, 'private', makerSa);
    const access = `/v1/projects/${workspace.project_id}/apps/${madeAppId}/access`;
    const change = (secret: string) =>
      app.request(access, { method: 'PATCH', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'project' }) });
    expect((await call('GET', access, await mintFor(makerSa, 'maker'))).status).toBe(200);
    const switched = await mintFor(makerSa, 'other');
    const read = (await call('GET', access, switched)).status;
    const changed = (await change(switched)).status;
    const [stored] = await db.select({ accessMode: apps.accessMode }).from(apps).where(eq(apps.appId, madeAppId));
    expect({ read, changed, mode: stored?.accessMode }).toEqual({ read: 404, changed: 404, mode: 'private' });
  });

  test('a restricted App whose allow-list names the running agent gives its session a token (AD90)', async () => {
    const listedAppId = await seedApp(`listed-${crypto.randomUUID().slice(0, 8)}`, 'restricted', crypto.randomUUID());
    await db.insert(appAgentAccessGrants).values({ appId: listedAppId, serviceAccountId: otherSa });
    const other = await mintFor(otherSa, 'other');
    expect((await call('POST', `/v1/projects/${workspace.project_id}/apps/${listedAppId}/access-session`, other)).status).toBe(200);
    expect((await token(listedAppId, other)).status).toBe(200);
    // The App list shows what one App read and the gate admit (Strix review 10: no list that disagrees with the gate).
    const listed = await call('GET', `/v1/projects/${workspace.project_id}/apps`, other);
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { apps: Array<{ app_id: string }> }).apps.map((a) => a.app_id)).toContain(listedAppId);
  });
});

describe('Strix review 13: a person-driven session token (a pat bound to a session, no service account) a guest reaches', () => {
  test("lists, reads, signs in to and opens none of the member's Apps", async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId, accountId: workspace.account_id, projectId: workspace.project_id, branchName: sessionId, createdBy: PERSON, status: 'running', agentName: 'fixture-agent',
    });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
    const minted = await createAccountToken({
      accountId: workspace.account_id, projectId: workspace.project_id, userId: PERSON, sessionId, onBehalfOfUserId: PERSON, name: 'person session',
    });
    const wideAppId = await seedApp(`pwide-${crypto.randomUUID().slice(0, 8)}`, 'project', crypto.randomUUID());
    const listed = async () => {
      const res = await call('GET', `/v1/projects/${workspace.project_id}/apps`, minted.secretKey);
      expect(res.status).toBe(200);
      return ((await res.json()) as { apps: Array<{ app_id: string }> }).apps.map((a) => a.app_id);
    };
    const row = async (appId: string) => (await db.select().from(apps).where(eq(apps.appId, appId)))[0]!;
    // The member's own session: the workspace App and the App shared with the member.
    expect(await listed()).toEqual(expect.arrayContaining([wideAppId, appIds.persons!]));
    expect(await appAccessibleToUser(await row(wideAppId), PERSON, minted.tokenId)).toBe(true);
    // Shared with a guest by name: the session acts under the guest's limits.
    await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
    clearAuthorizeCaches();
    const after = await listed();
    expect(after).not.toContain(wideAppId);
    expect(after).not.toContain(appIds.persons!);
    expect((await call('GET', `/v1/projects/${workspace.project_id}/apps/${wideAppId}`, minted.secretKey)).status).toBe(404);
    expect((await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.persons!}/token`, minted.secretKey)).status).toBe(404);
    expect(await appAccessibleToUser(await row(wideAppId), PERSON, minted.tokenId)).toBe(false);
    expect(await appAccessibleToUser(await row(appIds.persons!), PERSON, minted.tokenId)).toBe(false);
  });
});

describe("Strix review 15: an App link from a member's My Kortix session a guest reaches", () => {
  test('names the guest, never the member, on an App both may open', async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId, accountId: workspace.account_id, projectId: workspace.project_id, branchName: sessionId, createdBy: PERSON, status: 'running', agentName: 'fixture-agent',
    });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
    const minted = await createAccountToken({
      accountId: workspace.account_id, projectId: workspace.project_id, userId: PERSON, sessionId, onBehalfOfUserId: PERSON, name: 'person session r15',
    });
    const both = await seedApp(`r15-${crypto.randomUUID().slice(0, 8)}`, 'restricted', crypto.randomUUID());
    await db.insert(appAccessGrants).values([
      { appId: both, principalType: 'member', principalId: PERSON },
      { appId: both, principalType: 'member', principalId: GUEST },
    ]);
    const linkUser = async () => {
      const res = await call('POST', `/v1/projects/${workspace.project_id}/apps/${both}/access-session`, minted.secretKey);
      expect(res.status).toBe(200);
      return accessPayload((await res.json()).url).userId;
    };
    // The member's own session: the link names the member.
    expect(await linkUser()).toBe(PERSON);
    await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
    clearAuthorizeCaches();
    // A guest reached it: the link names the guest (who may open the App), never the member.
    expect(await linkUser()).toBe(GUEST);
  });

  test("the uses list of an App the guest may open names none of the member's private Apps once a guest reaches the session", async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId, accountId: workspace.account_id, projectId: workspace.project_id, branchName: sessionId, createdBy: PERSON, status: 'running', agentName: 'fixture-agent',
    });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
    const minted = await createAccountToken({
      accountId: workspace.account_id, projectId: workspace.project_id, userId: PERSON, sessionId, onBehalfOfUserId: PERSON, name: 'person session r15 links',
    });
    const both = await seedApp(`r15l-${crypto.randomUUID().slice(0, 8)}`, 'restricted', crypto.randomUUID());
    await db.insert(appAccessGrants).values([
      { appId: both, principalType: 'member', principalId: PERSON },
      { appId: both, principalType: 'member', principalId: GUEST },
    ]);
    const hiddenSlug = `r15h-${crypto.randomUUID().slice(0, 8)}`;
    const hidden = await seedApp(hiddenSlug, 'private', PERSON);
    await db.insert(appLinks).values({ appId: both, usesAppId: hidden });
    const uses = async () => {
      const res = await call('GET', `/v1/projects/${workspace.project_id}/apps/${both}`, minted.secretKey);
      expect(res.status).toBe(200);
      return ((await res.json()) as { uses: string[] }).uses;
    };
    // The member's own session: the member's private App is named.
    expect(await uses()).toContain(hiddenSlug);
    await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
    clearAuthorizeCaches();
    expect(await uses()).not.toContain(hiddenSlug);
  });
});

describe('Strix review 14: the Apps a session a guest reaches lists in a channel and reads through its person', () => {
  test("a channel's Apps: the member's own session lists the member's private App; once a guest reaches the session it does not", async () => {
    const spaceId = crypto.randomUUID();
    const thread = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const [project] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, workspace.project_id));
    const metadata = (project?.metadata ?? {}) as { experimental?: Record<string, unknown> };
    await db.update(projects).set({ metadata: { ...metadata, experimental: { ...(metadata.experimental ?? {}), channels: true } } }).where(eq(projects.projectId, workspace.project_id));
    await db.insert(projectSpaces).values({ spaceId, accountId: workspace.account_id, projectId: workspace.project_id, kind: 'channel', slug: `r14-${spaceId.slice(0, 6)}`, name: 'r14', createdBy: PERSON });
    // The guest is a named member of the channel: the channel itself stays open to them.
    await db.insert(projectSpaceMembers).values([
      { spaceId, userId: PERSON, addedBy: PERSON },
      { spaceId, userId: GUEST, addedBy: PERSON },
    ]);
    const base = { accountId: workspace.account_id, projectId: workspace.project_id, createdBy: PERSON, status: 'running' as const, agentName: 'fixture-agent' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: thread, branchName: thread, spaceId, visibility: 'project' as const },
      { ...base, sessionId, branchName: sessionId },
    ]);
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
    const privateApp = await seedApp(`r14-${crypto.randomUUID().slice(0, 8)}`, 'private', PERSON);
    await db.insert(appDeployments).values({ appId: privateApp, version: 1, status: 'ready', sourceKind: 'static', sourceSessionId: thread, runtimeVersion: 'synthetic', createdBy: PERSON } as never);
    const minted = await createAccountToken({
      accountId: workspace.account_id, projectId: workspace.project_id, userId: PERSON, sessionId, onBehalfOfUserId: PERSON, name: 'person session r14',
    });
    const listed = async () => {
      const res = await call('GET', `/v1/projects/${workspace.project_id}/spaces/${spaceId}/apps`, minted.secretKey);
      expect(res.status).toBe(200);
      return ((await res.json()) as { apps: Array<{ app_id: string }> }).apps.map((a) => a.app_id);
    };
    expect(await listed()).toContain(privateApp);
    await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
    clearAuthorizeCaches();
    expect(await listed()).not.toContain(privateApp);
  });

  test("an agent session a guest reaches does not see the member's App through its person: 404, as for a missing App", async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId, accountId: workspace.account_id, projectId: workspace.project_id, branchName: sessionId, createdBy: PERSON, status: 'running', agentName: 'fixture-agent',
    });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
    const minted = await createAccountToken({
      accountId: workspace.account_id, projectId: workspace.project_id, userId: PERSON, sessionId, serviceAccountId: agentSa,
      onBehalfOfUserId: PERSON, name: 'agent session r14',
      agentGrant: { agent: 'fixture-agent', permissions: 'all', connectors: 'all', apps: [GRANTED] },
    });
    const read = async () => (await call('GET', `/v1/projects/${workspace.project_id}/apps/${appIds.persons!}`, minted.secretKey)).status;
    // Its own session: the App the person sees is seen (the agent is refused opening it, with the request to make).
    expect(await read()).not.toBe(404);
    await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
    clearAuthorizeCaches();
    expect(await read()).toBe(404);
  });
});
