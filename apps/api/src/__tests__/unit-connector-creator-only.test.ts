/**
 * The creator-only path of `POST /projects/:id/connectors` (Drive-style Access
 * Plan AD89): a caller who holds `project.connector.create` but not
 * `project.connector.write` adds a NEW connector to kortix.yaml only. It drives
 * the real connector router: `resolveAdmin` refuses, `resolveConnectorCreator`
 * answers.
 *
 * Strix finding 8: the creator path forwarded any `provider`. `computer`
 * writes a connector row straight to the database, outside kortix.yaml and its
 * reserved-slug checks. The creator path accepts only the providers that write
 * kortix.yaml.
 */
import { describe, expect, test } from 'bun:test';
import { createConnectorRouter, type ConnectorPrincipal, type ConnectorRouterDeps } from '../connectors/router';

const PROJECT = 'proj-1';
const MEMBER = 'user-member';

function harness() {
  const created: Array<Record<string, unknown>> = [];
  const deps: ConnectorRouterDeps = {
    featureFlagEnabled: async () => true,
    resolvePrincipal: async () => ({ accountId: 'acct-1', userId: MEMBER }) as ConnectorPrincipal,
    resolveProjectPrincipal: async () => ({ accountId: 'acct-1', userId: MEMBER }) as ConnectorPrincipal,
    makeGatewayDeps: (() => ({}) as unknown) as ConnectorRouterDeps['makeGatewayDeps'],
    listCatalog: async () => [],
    resolveAdmin: async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    },
    resolveConnectorCreator: async () => ({ accountId: 'acct-1', userId: MEMBER }),
    listConnectors: async () => [],
    syncConnectors: async () => ({ synced: 0, errors: [] }),
    createConnector: async (_projectId, _accountId, draft) => {
      created.push(draft);
      return { ok: true };
    },
  };
  const app = createConnectorRouter(deps);
  const post = (body: Record<string, unknown>) =>
    app.fetch(
      new Request(`http://x/projects/${PROJECT}/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  return { created, post };
}

describe('the creator-only connector add (AD89)', () => {
  test('a creator adds an mcp connector: the draft is create_only', async () => {
    const h = harness();
    const res = await h.post({ slug: 'example-tools', provider: 'mcp', url: 'https://tools.example.test/mcp', auth: { type: 'none' } });
    expect(res.status).toBe(200);
    expect(h.created).toHaveLength(1);
    expect(h.created[0]?.create_only).toBe(true);
  });

  test('a creator sends provider computer → 400 provider_not_allowed; nothing is created', async () => {
    const h = harness();
    const res = await h.post({ slug: 'kortix-vault', provider: 'computer', auth: { type: 'none' } });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('provider_not_allowed');
    expect(h.created).toHaveLength(0);
  });

  test('a creator sends a provider outside the documented list → 400; nothing is created', async () => {
    const h = harness();
    for (const provider of ['unknown', 42, null]) {
      const res = await h.post({ slug: 'example-other', provider, auth: { type: 'none' } });
      expect(res.status).toBe(400);
    }
    expect(h.created).toHaveLength(0);
  });
});

describe('Strix review 13: a spec from the repository names its own server', () => {
  test('a creator adds an openapi connector whose spec is a repository path → 403 custom_connector_needs_human; nothing is created', async () => {
    const h = harness();
    const res = await h.post({ slug: 'example-spec', provider: 'openapi', spec: 'specs/api.yaml', auth: { type: 'none' } });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('custom_connector_needs_human');
    expect(h.created).toHaveLength(0);
  });

  test('an agent session adds the same connector → 403; a person who administers connectors adds it', async () => {
    const { customSourceRefusal } = await import('../connectors/routes/custom-source');
    const draft = { slug: 'example-spec', provider: 'openapi', spec: 'specs/api.yaml' };
    const agent = { isAgentCaller: () => true } as unknown as ConnectorRouterDeps;
    const person = { isAgentCaller: () => false } as unknown as ConnectorRouterDeps;
    expect((await customSourceRefusal({} as never, agent, PROJECT, draft))?.code).toBe('custom_connector_needs_human');
    expect(await customSourceRefusal({} as never, person, PROJECT, draft)).toBeNull();
  });
});
