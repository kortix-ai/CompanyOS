import { describe, expect, test } from 'bun:test';
import type { GatewayDeps } from './gateway';
import { passiveReader } from './passive-read';
import type { CatalogConnector, ConnectorPrincipal } from './router-contract';

const PRINCIPAL: ConnectorPrincipal = {
  userId: 'user-1',
  accountId: 'account-1',
  projectId: 'project-1',
  sessionId: null,
  subject: { userId: 'user-1', groupIds: [] },
};

const account = (id: string, isDefault = false) => ({ connection_id: id, label: id, owner_type: 'project', is_default: isDefault });
const github = (over: Partial<CatalogConnector> = {}): CatalogConnector => ({
  slug: 'github',
  name: 'GitHub',
  provider: 'openapi',
  status: 'active',
  actions: [{ path: 'get_a_pull_request', name: 'Get', description: '', risk: 'read', inputSchema: null }],
  ...over,
});
const READ = { app: 'github', action: 'get_a_pull_request', args: { pull_number: 7 } };

/** A gateway where only `reaches` may read the pull request. */
function setup(catalog: CatalogConnector[], reaches: string | null) {
  const ranAs: Array<string | null> = [];
  const makeGatewayDeps = (principal: ConnectorPrincipal): GatewayDeps => ({
    loadConnectorBySlug: async () => ({
      connectorId: 'c1', slug: 'github', provider: 'openapi', baseUrl: 'https://api.example.test', auth: { type: 'none' },
      hasAuth: false, credentialMode: 'shared', sensitive: false, enabled: true,
    }) as never,
    loadAction: async () => ({ path: 'get_a_pull_request', risk: 'read', binding: { kind: 'openapi', method: 'GET', path: '/pr' } }) as never,
    resolveCredential: async () => null,
    loadPolicies: async () => [],
    recordExecution: async () => null,
    fetchImpl: async () => {
      const as = principal.requestedConnectorAccount ?? null;
      ranAs.push(as);
      const ok = as === reaches;
      return { status: ok ? 200 : 404, ok, text: async () => (ok ? '{"title":"Hello","number":7}' : '{}') };
    },
  });
  return { ranAs, read: passiveReader({ listCatalog: async () => catalog, makeGatewayDeps }, PRINCIPAL) };
}

describe('passiveReader', () => {
  test('runs the read as the default account first, then as the others until one reaches the record', async () => {
    const { read, ranAs } = setup([github({ accounts: [account('a'), account('b', true), account('c')] })], 'a');
    expect(await read(READ)).toEqual({ title: 'Hello', number: 7 });
    expect(ranAs).toEqual(['b', 'a']);
  });

  test('tries at most three accounts', async () => {
    const { read, ranAs } = setup([github({ accounts: ['a', 'b', 'c', 'd'].map((id) => account(id)) })], 'd');
    expect(await read(READ)).toBeUndefined();
    expect(ranAs).toEqual(['a', 'b', 'c']);
  });

  test('another app, a connector without the action, and the action as a write are never called', async () => {
    const { read, ranAs } = setup([
      github({ slug: 'gitlab', name: 'GitLab' }),
      github({ actions: [] }),
      github({ actions: [{ path: 'get_a_pull_request', name: 'Get', description: '', risk: 'write', inputSchema: null }] }),
    ], null);
    expect(await read(READ)).toBeUndefined();
    expect(ranAs).toEqual([]);
  });
});
