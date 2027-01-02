import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { config } from '../../config';
import { bearerToken } from '../../shared/bearer-token';
import { dispatchProviderRelay } from '../../shared/provider-relay-context';
import { isUuid } from '../../shared/validate';

const APPLICATION_HEADERS = [
  'content-type', 'x-kortix-relay', 'x-kortix-relay-meta', 'x-kortix-relay-probe',
];
const RESPONSE_HEADERS = [
  'content-type', 'retry-after', 'x-kortix-relay', 'x-kortix-relay-status', 'x-kortix-relay-error',
];

/** Fixed operations only. The inner route authenticates the PAT and owns policy. */
export function createProviderRelayApp(dispatch: (request: Request) => Promise<Response>) {
  const app = new Hono();
  app.post('/:operation', async (c) => {
    const operation = c.req.param('operation');
    if (!['broker', 'relay', 'probe'].includes(operation)) return c.notFound();
    const expected = Buffer.from(config.PLATINUM_SECRET_RELAY_TOKEN ?? '');
    const given = Buffer.from(bearerToken(c.req.header('authorization')) ?? '');
    if (!expected.length) return c.json({ code: 'provider_relay_unavailable' }, 503);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      return c.json({ code: 'provider_relay_unauthorized' }, 401);
    }
    const sandboxId = c.req.header('x-pt-sandbox-id') ?? '';
    const agentInstanceId = c.req.header('x-pt-relay-agent') ?? '';
    const generation = c.req.header('x-pt-relay-generation') ?? '';
    const workspaceId = c.req.header('x-kortix-workspace-id') ?? '';
    const identifier = c.req.header('x-kortix-secret-identifier') ?? '';
    const token = c.req.header('x-kortix-session-token') ?? '';
    if (c.req.header('x-pt-relay-version') !== '1' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(sandboxId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(agentInstanceId) ||
      !/^[1-9][0-9]{0,19}$/.test(generation) || !isUuid(workspaceId) ||
      !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,255}$/.test(identifier) ||
      !/^kortix_pat_[A-Za-z0-9_-]{1,512}$/.test(token)) {
      return c.json({ code: 'invalid_provider_relay' }, 400);
    }
    const headers = new Headers({ authorization: `Bearer ${token}` });
    for (const name of APPLICATION_HEADERS) {
      const value = c.req.header(name);
      if (value) headers.set(name, value);
    }
    if (operation === 'probe') headers.set('x-kortix-relay-probe', '1');
    const target = new URL(c.req.url);
    target.pathname = `/v1/projects/${workspaceId}/secrets/${identifier}/${operation === 'broker' ? 'broker' : 'relay'}`;
    target.search = '';
    const request = new Request(target, {
      method: 'POST', headers, body: c.req.raw.body, signal: c.req.raw.signal,
    });
    const response = await dispatchProviderRelay(request, { sandboxId, agentInstanceId, generation }, dispatch);
    const responseHeaders = new Headers();
    for (const name of RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    return new Response(response.body, { status: response.status, headers: responseHeaders });
  });
  return app;
}
