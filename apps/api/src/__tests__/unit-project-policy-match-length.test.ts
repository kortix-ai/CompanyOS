import { describe, expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { registerProjectPolicyRoutes } from '../connectors/routes/settings';
import type { ConnectorRouterDeps } from '../connectors/router';

function fixture() {
  const writes: string[][] = [];
  const deps: ConnectorRouterDeps = {
    featureFlagEnabled: async () => true,
    resolvePrincipal: async () => null,
    resolveProjectPrincipal: async () => null,
    makeGatewayDeps: () => { throw new Error('unused'); },
    listCatalog: async () => [],
    resolveAdmin: async () => ({ accountId: 'account-test', userId: 'user-test' }),
    listConnectors: async () => [],
    syncConnectors: async () => ({ synced: 0, errors: [] }),
    setProjectPolicies: async (_project, _account, policies) => {
      writes.push(policies.map((p) => p.match));
      return { ok: true };
    },
  };
  const app = new OpenAPIHono();
  registerProjectPolicyRoutes(app, deps);
  return {
    writes,
    put: (matches: string[]) => app.request('/projects/project-test/policies', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policies: matches.map((match) => ({ match, action: 'block' })) }),
    }),
  };
}

describe('project policy matcher storage limit', () => {
  test('rejects a matcher beyond varchar(512) before writing any policies', async () => {
    const { put, writes } = fixture();
    const response = await put(['gmail.*', 'a'.repeat(513)]);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'policy #2: `match` must be at most 512 characters' });
    expect(writes).toEqual([]);
  });

  test('accepts and trims a matcher at the storage limit', async () => {
    const { put, writes } = fixture();
    expect((await put([`  ${'a'.repeat(512)}  `])).status).toBe(200);
    expect(writes).toEqual([['a'.repeat(512)]]);
  });

  test('counts Unicode characters rather than UTF-16 code units', async () => {
    const { put, writes } = fixture();
    expect((await put(['😀'.repeat(512)])).status).toBe(200);
    expect((await put(['😀'.repeat(513)])).status).toBe(400);
    expect(writes).toHaveLength(1);
  });
});
