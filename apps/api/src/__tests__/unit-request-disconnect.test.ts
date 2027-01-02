import { expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';

const captured = mock(() => {});
mock.module('../lib/sentry', () => ({
  addBreadcrumb: () => {}, captureException: captured, isSentryIgnoredError: () => false,
}));
const { installHttpErrors } = await import('../http-errors');
const { readUploadBody } = await import('../drives/read-upload-body');

test('an interrupted inbound upload is a typed 400, not a captured server failure', async () => {
  const app = new OpenAPIHono();
  installHttpErrors(app);
  const { promise: handled, resolve: finish } = Promise.withResolvers<Response>();
  app.put('/upload', async (c) => { await readUploadBody(c); return c.text('saved'); });
  const server = Bun.serve({ port: 0, async fetch(request) {
    const response = await app.fetch(request);
    finish(response);
    return response;
  } });
  try {
    if (server.port === undefined) throw new Error('TCP server has no port');
    await Bun.connect({ hostname: 'localhost', port: server.port, socket: {
      open(socket) {
        socket.write('PUT /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nx');
        setTimeout(() => socket.end(), 50);
      }, data() {},
    } });
    const response = await handled;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'request_aborted' });
    expect(captured).not.toHaveBeenCalled();
  } finally { server.stop(true); }
});

test('a complete upload preserves its bytes for config and ordinary files', async () => {
  captured.mockClear();
  const app = new OpenAPIHono();
  installHttpErrors(app);
  app.put('/upload', async (c) => c.body(await readUploadBody(c)));
  const body = 'name: café\n';
  const response = await app.request('/upload', { method: 'PUT', body });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
  expect(captured).not.toHaveBeenCalled();
});

test('an upstream AbortError on a live request still reports a server failure', async () => {
  captured.mockClear();
  const app = new OpenAPIHono();
  installHttpErrors(app);
  app.put('/upload', () => { throw new DOMException('The connection was closed.', 'AbortError'); });
  const response = await app.request('/upload', { method: 'PUT', body: 'complete' });
  expect(response.status).toBe(500);
  expect(captured).toHaveBeenCalledTimes(1);
});

test('an upstream abort is not hidden merely because the client disconnected', async () => {
  captured.mockClear();
  const app = new OpenAPIHono();
  installHttpErrors(app);
  app.put('/upload', () => { throw new DOMException('synthetic upstream failure', 'AbortError'); });
  const controller = new AbortController();
  controller.abort();
  const response = await app.request(new Request('http://localhost/upload', {
    method: 'PUT', signal: controller.signal,
  }));
  expect(response.status).toBe(500);
  expect(captured).toHaveBeenCalledTimes(1);
});
