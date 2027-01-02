import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { accountMembers, projectSessions, sessionSandboxes, type AgentGrant } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

// Keep remote config discovery out of this local transport test. Token validation,
// workspace fences, IAM, provider HTTP verification and route mounting stay real.
// eslint-disable-next-line kortix-api/projects-surface -- Fixture isolates remote config reconciliation only.
const grants = await import('../projects/lib/session-token-grant');
mock.module('../projects/lib/session-token-grant', () => ({
  ...grants,
  reconcileStoredSessionAgentGrant: async (input: { storedGrant?: AgentGrant | null }) => input.storedGrant ?? null,
}));
// eslint-disable-next-line kortix-api/layers -- Integration fixture exercises the assembled app over a real local socket.
const { app } = await import('../app');

let project: SeededProject;
const sessionId = crypto.randomUUID();
const userId = crypto.randomUUID();
const externalId = 'synthetic-provider-vm';
let token: string;
let providerStatus = 200;
let providerGeneration: string | null = null;
const verifications: Array<{ path: string; body: unknown }> = [];
const provider = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
  if (request.method !== 'POST') return new Response(null, { status: 404 });
  expect(request.headers.get('authorization')).toBe('Bearer synthetic-provider-key');
  const body: { generation?: string } = await request.json();
  verifications.push({ path: new URL(request.url).pathname, body });
  const stale = providerGeneration !== null && body.generation !== providerGeneration;
  return new Response(null, { status: stale ? 409 : providerStatus });
} });
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
const previous = { key: config.PLATINUM_API_KEY, url: config.PLATINUM_API_URL, relay: config.PLATINUM_SECRET_RELAY_TOKEN };

beforeAll(async () => {
  localTestDatabaseUrl();
  config.PLATINUM_API_KEY = 'synthetic-provider-key';
  config.PLATINUM_API_URL = provider.url.origin;
  config.PLATINUM_SECRET_RELAY_TOKEN = 'synthetic-integration-key';
  project = await seedProject('provider-secret-relay');
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
  await db.insert(projectSessions).values({ sessionId, accountId: project.account_id, projectId: project.project_id,
    branchName: sessionId, createdBy: userId, status: 'running', metadata: { platinum_secret_relay_v1: true } });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: project.account_id,
    projectId: project.project_id, externalId, status: 'active' });
  token = (await createAccountToken({ accountId: project.account_id, projectId: project.project_id, userId,
    sessionId, name: 'synthetic-provider-session', agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all', env: 'all' },
  })).secretKey;
});
afterAll(async () => {
  server.stop(true);
  provider.stop(true);
  config.PLATINUM_API_KEY = previous.key;
  config.PLATINUM_API_URL = previous.url;
  config.PLATINUM_SECRET_RELAY_TOKEN = previous.relay;
  if (project) {
    await db.update(projectSessions).set({ metadata: { deletedAt: new Date().toISOString() } }).where(eq(projectSessions.sessionId, sessionId));
    await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    await db.delete(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    await removeSeeded([project]);
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
});
function request(operation = 'probe', headers: Record<string, string> = {}) {
  return fetch(new URL(`/v1/internal/provider-relay/platinum/${operation}`, server.url), {
    method: 'POST', headers: {
      authorization: 'Bearer synthetic-integration-key', 'x-pt-relay-version': '1',
      'x-pt-sandbox-id': externalId, 'x-pt-relay-agent': 'synthetic-host-instance', 'x-pt-relay-generation': '42',
      'x-kortix-session-token': token, 'x-kortix-workspace-id': project.project_id, 'x-kortix-secret-identifier': 'PRIMARY',
      ...headers,
    },
  });
}

test('full HTTP mount preserves server-only identity through real PAT and workspace authorization', async () => {
  const response = await request();
  expect(response.status, await response.text()).toBe(204);
  expect(response.headers.get('x-kortix-relay')).toBe('1');
  expect(verifications).toEqual([{ path: `/v1/sandboxes/${externalId}/kortix-relay/verify`,
    body: { v: 1, agent_instance_id: 'synthetic-host-instance', generation: '42' } }]);
});
test('provider status is checked online for each request and fails closed', async () => {
  for (const status of [409, 503]) {
    providerStatus = status;
    expect((await request()).status).toBe(status === 409 ? 403 : 503);
  }
  providerStatus = 200;
  expect((await request()).status).toBe(204);
});
test('first protected probe after wake uses the current provider generation, not the old address', async () => {
  const box = eq(sessionSandboxes.sessionId, sessionId);
  try {
    await db.update(sessionSandboxes).set({ status: 'stopped' }).where(box);
    expect((await request()).status).toBe(401);
    providerGeneration = '43';
    await db.update(sessionSandboxes).set({
      status: 'active', metadata: { egress_ips: ['192.0.2.10', '2001:db8::10'] },
    }).where(box);
    expect((await request('probe', { 'x-pt-relay-generation': '43' })).status).toBe(204);
    expect((await request()).status).toBe(403);
  } finally {
    providerGeneration = null;
    await db.update(sessionSandboxes).set({ status: 'active', metadata: {} }).where(box);
  }
});

test('provider admission never substitutes for the session PAT or its workspace fence', async () => {
  expect((await request('probe', { 'x-kortix-session-token': 'kortix_pat_invalid' })).status).toBe(401);
  expect((await request('probe', { 'x-kortix-workspace-id': crypto.randomUUID() })).status).toBe(403);
});
test('enrolled direct route rejects spoofed provider headers and preserves legacy behavior on unmarked rows', async () => {
  const path = `/v1/projects/${project.project_id}/secrets/PRIMARY/relay`;
  const headers = { authorization: `Bearer ${token}`, 'x-kortix-relay-probe': '1',
    'x-pt-sandbox-id': externalId, 'x-pt-relay-agent': 'synthetic-host-instance', 'x-pt-relay-generation': '42' };
  expect((await fetch(new URL(path, server.url), { method: 'POST', headers })).status).toBe(403);
  await db.update(projectSessions).set({ metadata: {} }).where(eq(projectSessions.sessionId, sessionId));
  expect((await fetch(new URL(path, server.url), { method: 'POST', headers })).status).toBe(204);
  expect((await request()).status).toBe(204);
});


test('enrollment belongs to the durable session even when sandbox metadata or placement changes', async () => {
  await db.update(projectSessions).set({ metadata: { platinum_secret_relay_v1: true } }).where(eq(projectSessions.sessionId, sessionId));
  await db.update(sessionSandboxes).set({ metadata: {}, status: 'stopped' }).where(eq(sessionSandboxes.sessionId, sessionId));
  const path = `/v1/projects/${project.project_id}/secrets/PRIMARY/relay`;
  expect((await fetch(new URL(path, server.url), { method: 'POST', headers: {
    authorization: `Bearer ${token}`, 'x-kortix-relay-probe': '1',
  } })).status).toBe(401);
  expect((await request()).status).toBe(401);
  await db.update(sessionSandboxes).set({ status: 'active' }).where(eq(sessionSandboxes.sessionId, sessionId));
  expect((await fetch(new URL(path, server.url), { method: 'POST', headers: {
    authorization: `Bearer ${token}`, 'x-kortix-relay-probe': '1',
  } })).status).toBe(403);
});
