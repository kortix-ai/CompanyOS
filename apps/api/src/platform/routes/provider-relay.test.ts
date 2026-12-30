import { afterEach, expect, test } from 'bun:test';
import { config } from '../../config';
import { providerRelayIdentity } from '../../shared/provider-relay-context';
import { createProviderRelayApp } from './provider-relay';

const previous = config.PLATINUM_SECRET_RELAY_TOKEN;
afterEach(() => { config.PLATINUM_SECRET_RELAY_TOKEN = previous; });
function request(signal?: AbortSignal, body?: ReadableStream<Uint8Array>) {
  config.PLATINUM_SECRET_RELAY_TOKEN = 'synthetic-integration-key';
  return new Request('http://localhost/relay?target=https://untrusted.example', {
    method: 'POST', signal, body,
    headers: {
      authorization: 'Bearer synthetic-integration-key', 'x-pt-relay-version': '1',
      'x-pt-sandbox-id': 'synthetic-vm', 'x-pt-relay-agent': 'synthetic-host', 'x-pt-relay-generation': '42',
      'x-kortix-session-token': 'kortix_pat_synthetic', 'x-kortix-workspace-id': '33333333-3333-4333-8333-333333333333',
      'x-kortix-secret-identifier': 'PRIMARY', 'content-type': 'application/octet-stream',
      'x-kortix-relay-meta': 'opaque-meta', 'x-untrusted': 'drop-me', 'cf-connecting-ip': '198.51.100.1',
    },
  });
}

test('adapter streams opaque bytes, strips non-allowlisted metadata and keeps identity out of headers', async () => {
  const input = new Uint8Array([0, 255, 13, 10, 128]);
  let inner: Request | undefined;
  const app = createProviderRelayApp(async (req) => {
    inner = req;
    expect(providerRelayIdentity(req)).toEqual({ sandboxId: 'synthetic-vm', agentInstanceId: 'synthetic-host', generation: '42' });
    expect(new URL(req.url).pathname).toBe('/v1/projects/33333333-3333-4333-8333-333333333333/secrets/PRIMARY/relay');
    expect(new URL(req.url).search).toBe('');
    expect(Object.fromEntries(req.headers)).toEqual({ authorization: 'Bearer kortix_pat_synthetic',
      'content-type': 'application/octet-stream', 'x-kortix-relay-meta': 'opaque-meta' });
    expect(new Uint8Array(await req.arrayBuffer())).toEqual(input);
    return new Response(input, { headers: { 'content-type': 'application/octet-stream',
      'x-kortix-relay-status': 'opaque-status', 'x-untrusted': 'drop-me' } });
  });
  const response = await app.fetch(request(undefined, new ReadableStream({ start(c) { c.enqueue(input); c.close(); } })));
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(input);
  expect(response.headers.get('x-kortix-relay-status')).toBe('opaque-status');
  expect(response.headers.get('x-untrusted')).toBeNull();
  if (!inner) throw new Error('No dispatch');
  expect(providerRelayIdentity(inner)).toBeUndefined();
});
test('adapter propagates abort and response cancellation without buffering an open stream', async () => {
  const controller = new AbortController();
  let aborted = false;
  let cancelled = false;
  const app = createProviderRelayApp(async (req) => {
    req.signal.addEventListener('abort', () => { aborted = true; });
    return new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    }));
  });
  const response = await app.fetch(request(controller.signal));
  controller.abort();
  expect(aborted).toBe(true);
  const reader = response.body?.getReader();
  expect(await reader?.read()).toEqual({ value: new Uint8Array([1]), done: false });
  await reader?.cancel();
  expect(cancelled).toBe(true);
});
