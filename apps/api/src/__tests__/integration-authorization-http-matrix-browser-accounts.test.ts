import { afterAll, expect } from 'bun:test';

// Only the provider transport is synthetic. No browser, navigation or credentials.
// eslint-disable-next-line no-restricted-properties -- Synthetic provider config before application import.
process.env.PLATINUM_API_URL = 'https://platinum.invalid';
// eslint-disable-next-line no-restricted-properties -- Synthetic provider config before application import.
process.env.PLATINUM_API_KEY = 'synthetic-browser-accounts';
const { browserAccountRuns, browserAccounts, connectorConnections, connectors } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { setPlatinumBrowsersFetchForTests } = await import('../connectors/kortix-agent/browser/platinum');
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const calls: Array<{ key: string; body: unknown }> = [];
let cookies = 3;
setPlatinumBrowsersFetchForTests(async (input, init) => {
  const url = new URL(input);
  if (url.hostname !== 'platinum.invalid') throw new Error('Only the synthetic provider is allowed');
  const key = `${init?.method ?? 'GET'} ${url.pathname}`;
  const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  calls.push({ key, body });
  if (key === 'POST /v1/browsers/profiles') return Response.json({ id: `bpf_${crypto.randomUUID().replaceAll('-', '')}` }, { status: 201 });
  // Stop at durable connect intent: no browser is handed out, so no CDP or live link can open.
  if (key === 'POST /v1/browsers') return Response.json({ code: 'in_progress', error: 'Synthetic browser starting' }, { status: 409 });
  if (key === 'GET /v1/browsers') return Response.json({ rows: [], total: 0 });
  if (/^DELETE \/v1\/browsers\/profiles\/bpf_/.test(key)) return Response.json({ deleted: true });
  if (/^POST \/v1\/browsers\/brw_.*\/save-profile$/.test(key)) return Response.json({ cookie_count: cookies, origins: ['https://login.example.test'] });
  if (/^GET \/v1\/browsers\/brw_/.test(key)) return Response.json({ id: url.pathname.split('/')[3], status: 'running', usage: { residential_bytes: 0 } });
  if (/^DELETE \/v1\/browsers\/brw_/.test(key)) return Response.json({ deleted: true });
  throw new Error(`Unexpected synthetic provider call: ${key}`);
});
afterAll(() => setPlatinumBrowsersFetchForTests(null));

async function connector(cell: AuthorizationMatrixCell) {
  const [row] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId,
    slug: `matrix-browser-${crypto.randomUUID()}`, name: 'Synthetic Browser', providerType: 'mcp',
    config: { url: 'https://agent.mcp.kortix.com/browser' },
  }).returning();
  if (!row) throw new Error('Missing synthetic connector');
  return row;
}

async function resource(cell: AuthorizationMatrixCell, connectorId: string, operation: string, ownerId = cell.userId) {
  const [connection] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId,
    connectorId, ownerType: 'member', ownerId, label: `Synthetic private account ${crypto.randomUUID()}`, status: 'active',
  }).returning();
  if (!connection) throw new Error('Missing synthetic connection');
  const completing = operation === 'browser_accounts.connect.complete';
  const [row] = await db.insert(browserAccounts).values({ accountId: cell.accountId, projectId: cell.projectId, connectorId,
    connectionId: connection.connectionId, siteOrigin: 'https://login.example.test', startUrl: 'https://login.example.test/signin',
    country: 'US', state: 'connecting', createdBy: cell.userId, platinumProfileId: `bpf_${crypto.randomUUID().replaceAll('-', '')}`,
    ...(operation !== 'browser_accounts.connect' ? { leaseKind: 'connect', leaseHolder: `user:${cell.userId}`,
      leaseExpiresAt: new Date(Date.now() + 60_000), ...(completing
        ? { platinumBrowserId: `brw_${crypto.randomUUID().replaceAll('-', '')}` }
        : { pendingBrowserKey: `synthetic-${crypto.randomUUID()}` }) } : {}),
  }).returning();
  if (!row) throw new Error('Missing synthetic browser account');
  if (row.platinumBrowserId) await db.insert(browserAccountRuns).values({ browserAccountId: row.browserAccountId,
    accountId: cell.accountId, projectId: cell.projectId, userId: cell.userId, purpose: 'connect', platinumBrowserId: row.platinumBrowserId });
  return { ...row, connectionId: connection.connectionId };
}

async function state(projectId: string) {
  return {
    accounts: await db.select().from(browserAccounts).where(eq(browserAccounts.projectId, projectId)),
    connections: await db.select().from(connectorConnections).where(eq(connectorConnections.projectId, projectId)),
    runs: await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.projectId, projectId)),
  };
}

async function readback(cell: AuthorizationMatrixCell, connectionId: string) {
  const response = await cell.request('browser_accounts.get', { params: { connectionId } });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(JSON.stringify(body)).not.toMatch(/platinum_profile_id|live_url|cdp_url|password/);
  return body;
}

function refused(cell: AuthorizationMatrixCell, operation: string, status: number, body: unknown) {
  expect(status).toBe(403);
  expect(body).toMatchObject(cell.sessionCaller ? { code: 'operation_not_for_agents', operation }
    : cell.caller === 'service-account' ? { code: 'browser_account_people_only' } : { code: 'workspace_access_denied' });
}

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
contracts['browser_accounts.create'] = async cell => {
  await connector(cell);
  const before = await state(cell.projectId);
  const callsBefore = calls.length;
  const response = await cell.request('browser_accounts.create', { body: { label: 'Blank synthetic account', owner: 'me' } });
  const body = await response.json();
  if (cell.caller !== 'person' || cell.role === 'none') {
    refused(cell, 'browser_accounts.create', response.status, body);
    expect(await state(cell.projectId)).toEqual(before);
    expect(calls).toHaveLength(callsBefore);
    return;
  }
  expect(response.status).toBe(201);
  expect(body).toMatchObject({ connect: { status: 'not_needed' }, account: { label: 'Blank synthetic account',
    owner_type: 'member', owner_id: cell.userId, state: 'connected', in_use: null,
    site: { origin: 'about:blank', host: 'about:blank', start_url: 'about:blank' } } });
  const after = await state(cell.projectId);
  expect(after.accounts).toHaveLength(1);
  expect(after.connections).toHaveLength(before.connections.length + 1);
  expect(after.runs).toEqual([]);
  const account = after.accounts[0];
  if (!account?.connectionId) throw new Error('Create did not persist the account connection');
  expect(account).toMatchObject({ connectionId: body.account.connection_id, state: 'connected', siteOrigin: 'about:blank',
    startUrl: 'about:blank', platinumProfileId: expect.stringMatching(/^bpf_/), platinumBrowserId: null,
    leaseHolder: null, pendingBrowserKey: null, createdBy: cell.userId });
  expect(after.connections.find(row => row.connectionId === account.connectionId)).toMatchObject({ ownerType: 'member', ownerId: cell.userId, status: 'active' });
  expect(calls.slice(callsBefore)).toEqual([{ key: 'POST /v1/browsers/profiles', body: {
    name: `kortix-${account.browserAccountId}`, exportable: false, metadata: { kortix_workspace: cell.accountId,
      kortix_project: cell.projectId, kortix_browser_account: account.browserAccountId } } }]);
  expect(await readback(cell, account.connectionId)).toEqual(body.account);
};

for (const operation of ['browser_accounts.connect', 'browser_accounts.connect.cancel', 'browser_accounts.connect.complete']) {
  contracts[operation] = async cell => {
    const installed = await connector(cell);
    const account = await resource(cell, installed.connectorId, operation);
    const params = { connectionId: account.connectionId };
    const before = await state(cell.projectId);
    const callsBefore = calls.length;
    const response = await cell.request(operation, { params });
    const body = await response.json();
    if (cell.caller !== 'person' || cell.role === 'none') {
      refused(cell, operation, response.status, body);
      expect(await state(cell.projectId)).toEqual(before);
      expect(calls).toHaveLength(callsBefore);
      return;
    }
    expect(response.status).toBe(200);
    const after = await state(cell.projectId);
    const updated = after.accounts.find(row => row.browserAccountId === account.browserAccountId);
    if (operation === 'browser_accounts.connect') {
      expect(body).toEqual({ status: 'starting', retry_after_ms: 3_000 });
      expect(updated).toMatchObject({ state: 'connecting', platinumProfileId: account.platinumProfileId,
        platinumBrowserId: null, pendingBrowserKey: expect.stringMatching(/^kortix-connect-/), leaseKind: 'connect',
        leaseHolder: `user:${cell.userId}`, leaseExpiresAt: expect.any(Date) });
      expect(after.runs).toEqual(before.runs);
      expect(calls.slice(callsBefore)).toEqual([{ key: 'POST /v1/browsers', body: expect.objectContaining({ profile_id: account.platinumProfileId }) }]);
      expect(await readback(cell, account.connectionId)).toMatchObject({ state: 'connecting', in_use: { by: 'connect', holder_is_you: true } });
      const retry = await cell.request(operation, { params });
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(body);
      expect(await state(cell.projectId)).toEqual(after);
    } else if (operation === 'browser_accounts.connect.cancel') {
      expect(body).toEqual({ account: null });
      expect(updated).toBeUndefined();
      expect(after.connections.find(row => row.connectionId === account.connectionId)).toMatchObject({ status: 'revoked' });
      expect(calls.slice(callsBefore).map(call => call.key)).toContain(`DELETE /v1/browsers/profiles/${account.platinumProfileId}`);
      expect((await cell.request('browser_accounts.get', { params })).status).toBe(404);
    } else {
      expect(body).toMatchObject({ account: { connection_id: account.connectionId, state: 'connected', in_use: null },
        saved: { cookie_count: 3, origins: ['https://login.example.test'] } });
      expect(updated).toMatchObject({ state: 'connected', lastSavedAt: expect.any(Date), platinumProfileId: account.platinumProfileId,
        platinumBrowserId: null, pendingBrowserKey: null, leaseKind: null, leaseHolder: null, leaseExpiresAt: null });
      expect(after.runs.find(row => row.platinumBrowserId === account.platinumBrowserId)).toMatchObject({ closedAt: expect.any(Date), closeReason: 'connected' });
      expect(calls.slice(callsBefore)).toContainEqual({ key: `POST /v1/browsers/${account.platinumBrowserId}/save-profile`, body: { profile_id: account.platinumProfileId } });
      expect(calls.slice(callsBefore)).toContainEqual({ key: `DELETE /v1/browsers/${account.platinumBrowserId}`, body: null });
      expect(await readback(cell, account.connectionId)).toEqual(body.account);
      const replayCalls = calls.length;
      expect((await cell.request(operation, { params })).status).toBe(409);
      expect(await state(cell.projectId)).toEqual(after);
      expect(calls).toHaveLength(replayCalls);
      const empty = await resource(cell, installed.connectorId, operation);
      const emptyBefore = await state(cell.projectId);
      cookies = 0;
      try {
        const unsaved = await cell.request(operation, { params: { connectionId: empty.connectionId } });
        expect(unsaved.status).toBe(422);
        expect(await unsaved.json()).toMatchObject({ code: 'browser_account_not_signed_in' });
        expect(await state(cell.projectId)).toEqual(emptyBefore);
      } finally {
        cookies = 3;
      }
    }
    // Even a workspace owner cannot manage another person's private account.
    const foreign = await resource(cell, installed.connectorId, operation, crypto.randomUUID());
    const foreignBefore = await state(cell.projectId);
    const foreignCalls = calls.length;
    const denied = await cell.request(operation, { params: { connectionId: foreign.connectionId } });
    expect(denied.status).toBe(404);
    expect(await denied.json()).toMatchObject({ code: 'browser_account_not_found' });
    expect(await state(cell.projectId)).toEqual(foreignBefore);
    expect(calls).toHaveLength(foreignCalls);
  };
}

registerAuthorizationMatrix('browser-accounts', contracts, { metadata: { experimental: { platinum_browser: true } } });
