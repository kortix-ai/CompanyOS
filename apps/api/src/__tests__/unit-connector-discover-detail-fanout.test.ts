import { expect, test } from 'bun:test';
import { createConnectorRouter, type ConnectorRouterDeps } from '../connectors/router';

const flags: string[] = [];
const deps: ConnectorRouterDeps = {
  featureFlagEnabled: async (_projectId, key) => { flags.push(key); return false; },
  resolvePrincipal: async () => null,
  resolveProjectPrincipal: async () => null,
  makeGatewayDeps: () => { throw new Error('not used'); },
  listCatalog: async () => [],
  resolveAdmin: async () => ({ accountId: 'synthetic-account', userId: 'synthetic-user' }),
  listConnectors: async () => [],
  syncConnectors: async () => ({ synced: 0, errors: [] }),
  getDiscoverConnector: async (id) => ({ item: { id }, variants: [] }),
};

test('ordinary connector detail does not query unrelated feature flags', async () => {
  flags.length = 0;
  const app = createConnectorRouter(deps);
  const response = await app.request('/projects/synthetic-project/discover/connectors/detail?id=kortix:gmail');
  expect(response.status).toBe(200);
  expect(flags).toEqual([]);
});

test.each([
  ['channel:email', 'email_channel'],
  ['native:phone', 'phone_channel'],
  ['kortix:kortix_vault', 'agent_vault'],
  ['kortix:kortix_payments', 'agent_payments'],
  ['kortix:kortix_browser', 'platinum_browser'],
])('%s checks only its own flag and stays hidden', async (id, flag) => {
  flags.length = 0;
  const app = createConnectorRouter(deps);
  const response = await app.request(`/projects/synthetic-project/discover/connectors/detail?id=${id}`);
  expect(response.status).toBe(404);
  expect(flags).toEqual([flag]);
});

test('an enabled app is visible and Discord still honors deployment availability', async () => {
  const app = createConnectorRouter({ ...deps, featureFlagEnabled: async () => true, discordAvailable: () => false });
  expect((await app.request('/projects/synthetic-project/discover/connectors/detail?id=channel:email')).status).toBe(200);
  expect((await app.request('/projects/synthetic-project/discover/connectors/detail?id=channel:discord')).status).toBe(404);
});
