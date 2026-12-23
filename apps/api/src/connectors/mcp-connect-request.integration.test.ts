/**
 * Real-Postgres contract for a session's MCP sign-in request on an account that
 * an earlier sign-in already left a token on: only THIS request's sign-in
 * settles its Connect card and its finalize, never the older token.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { accounts, connectorConnections, connectors, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { upsertConnectionCredential } from './credentials';
import { dbConnectorRouterDeps } from './db-deps';
import { mergeRequestingSession, readRequestingSessionId } from './db-deps-connect';
import { createStoredDelegatedCredential } from './oauth2-delegated';
import {
  completeAuthorizationCodeSession,
  createAuthorizationCodeSession,
  loadOAuth2Application,
  registerConnectionOAuth2Client,
} from './oauth2-store';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const USER = crypto.randomUUID();
const CONNECTOR = crypto.randomUUID();
const CONNECTION = crypto.randomUUID();
const CALLBACK = 'https://api.kortix.test/v1/connectors/oauth2/callback';
/** A name that resolves (the egress guard looks it up); no request reaches it. */
const PROVIDER_HOST = 'example.com';
const realFetch = globalThis.fetch;

/** The provider: a token for every redeemed code, 401 for the MCP server itself. */
function stubProvider() {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const host = new Headers(init?.headers).get('host') ?? url.host;
    if (host !== PROVIDER_HOST) return realFetch(input, init);
    if (url.pathname !== '/token') return new Response('{}', { status: 401 });
    return Response.json({ token_type: 'bearer', expires_in: 3600, access_token: 'new-access', refresh_token: 'new-refresh' });
  }) as typeof fetch;
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'mcp-connect-request' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'mcp-connect-request', repoUrl: 'https://example.test/r.git' });
  await db.insert(connectors).values({
    connectorId: CONNECTOR, accountId: ACCOUNT, projectId: PROJECT, slug: 'cloudflare', name: 'Cloudflare', providerType: 'mcp',
    config: { url: 'https://example.com/mcp', transport: 'http', auth: { type: 'bearer' } },
  });
  await db.insert(connectorConnections).values({
    connectionId: CONNECTION, accountId: ACCOUNT, projectId: PROJECT, connectorId: CONNECTOR, ownerType: 'member', ownerId: USER, label: 'Private connection',
  });
  await registerConnectionOAuth2Client(
    {
      identity: { accountId: ACCOUNT, projectId: PROJECT, connectorId: CONNECTOR, connectionId: CONNECTION },
      registration: {
        registration_endpoint: `https://${PROVIDER_HOST}/register`,
        authorization_url: `https://${PROVIDER_HOST}/authorize`,
        token_url: `https://${PROVIDER_HOST}/token`,
      },
      callbackUrl: CALLBACK,
      clientMetadataUrl: 'https://api.kortix.test/v1/connectors/oauth2/client-metadata.json',
      createdBy: USER,
    },
    { fetchImpl: async () => Response.json({ client_id: 'synthetic-client', token_endpoint_auth_method: 'none' }, { status: 201 }) },
  );
  stubProvider();
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

/** What the session's Connect card reads. */
async function cardConnected(sessionId: string) {
  const rows = await dbConnectorRouterDeps.listSessionConnectRequests?.(PROJECT, sessionId, USER);
  return rows?.map((row) => row.connected);
}

/** What the card's Connect asks before it opens a sign-in page, and polls after. */
async function finalizeConnected() {
  const result = await dbConnectorRouterDeps.connectorFinalize?.(PROJECT, 'cloudflare', USER, { connectionId: CONNECTION }, 'me');
  return (result as { connected?: boolean } | null | undefined)?.connected;
}

/** One trip to the provider's page: consent, or the person cancels there. */
async function signIn(outcome: { code: string } | { providerError: string }) {
  const started = await createAuthorizationCodeSession({ connectionId: CONNECTION, initiatedBy: USER, callbackUrl: CALLBACK, browserBinding: 'browser' });
  const state = new URL(started.authorizationUrl).searchParams.get('state') ?? '';
  return completeAuthorizationCodeSession({
    stateHash: createHash('sha256').update(state).digest('hex'),
    browserBinding: 'browser',
    callbackUrl: CALLBACK,
    ...outcome,
  });
}

test('an older token never settles a new sign-in request: not before, not after a cancel, only its own success', async () => {
  const earlier = crypto.randomUUID();
  const current = crypto.randomUUID();
  const loaded = await loadOAuth2Application(CONNECTION);
  if (!loaded) throw new Error('no application');

  // An earlier session asked, and its sign-in landed.
  await mergeRequestingSession(CONNECTION, earlier);
  await upsertConnectionCredential({
    projectId: PROJECT, connectorId: CONNECTOR, connectionId: CONNECTION, kind: 'oauth2_delegated', startedAt: new Date(),
    value: createStoredDelegatedCredential(loaded.application, { access_token: 'old-access', token_type: 'bearer', expires_at: Date.now() + 3_600_000, scopes: [] }),
  });
  expect(await cardConnected(earlier)).toEqual([true]);
  expect(await finalizeConnected()).toBe(true);

  // A new session asks for the same account: its card offers Connect.
  await mergeRequestingSession(CONNECTION, current);
  expect(await cardConnected(current)).toEqual([false]);
  expect(await finalizeConnected()).toBe(false);
  expect(await cardConnected(earlier)).toEqual([true]);

  // The person cancels at the provider: still nothing to settle on.
  expect((await signIn({ providerError: 'access_denied' })).ok).toBe(false);
  expect(await cardConnected(current)).toEqual([false]);
  expect(await finalizeConnected()).toBe(false);

  // The retry succeeds: both read connected, and the request is spent.
  expect((await signIn({ code: 'fresh-code' })).ok).toBe(true);
  expect(await cardConnected(current)).toEqual([true]);
  expect(await finalizeConnected()).toBe(true);
  const [row] = await db.select({ metadata: connectorConnections.metadata }).from(connectorConnections).where(eq(connectorConnections.connectionId, CONNECTION));
  expect(readRequestingSessionId(row?.metadata)).toBeNull();
});
