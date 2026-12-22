import { afterEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { compressResponse } from '../middleware/compress';
import { documentsOf, sendDocument } from './encoded-document';

const gunzip = (res: Response) => new Response(res.body!.pipeThrough(new DecompressionStream('gzip'))).text();

const RealCompressionStream = globalThis.CompressionStream;
afterEach(() => { globalThis.CompressionStream = RealCompressionStream; });

test('a document is serialized and compressed once, and goes away with its source', async () => {
  let catalog = { models: 'a'.repeat(4096) };
  let serialized = 0;
  const document = documentsOf((source: typeof catalog) => (serialized++, source));
  const app = new Hono();
  app.use('*', compressResponse);
  app.get('/catalog', (c) => {
    c.header('Cache-Control', `private, max-age=${c.req.query('age')}`);
    return sendDocument(c, document(catalog));
  });
  let compressed = 0;
  globalThis.CompressionStream = class extends RealCompressionStream {
    constructor(format: CompressionFormat) {
      super(format);
      compressed++;
    }
  };
  const get = (age: number, headers: Record<string, string> = { 'accept-encoding': 'gzip' }) =>
    app.request(`/catalog?age=${age}`, { headers });

  const first = await Promise.all([get(1), get(2), get(3)]);
  for (const [i, res] of first.entries()) {
    // Bytes are shared; headers are the request's own.
    expect(res.headers.get('cache-control')).toBe(`private, max-age=${i + 1}`);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('vary')).toContain('Accept-Encoding');
    expect(await gunzip(res)).toBe(JSON.stringify(catalog));
  }
  expect([serialized, compressed]).toEqual([1, 1]);

  const plain = await get(1, {});
  expect(plain.headers.has('content-encoding')).toBe(false);
  expect(await plain.json()).toEqual(catalog);

  catalog = { models: 'b'.repeat(4096) };
  expect(await gunzip(await get(1))).toBe(JSON.stringify(catalog));
  expect([serialized, compressed]).toEqual([2, 2]);
});

test('a document under the compression floor keeps the normal path', async () => {
  const document = documentsOf((source: { ok: boolean }) => source)({ ok: true });
  const app = new Hono();
  app.get('/', (c) => sendDocument(c, document));
  const res = await app.request('/', { headers: { 'accept-encoding': 'gzip' } });
  expect(res.headers.has('content-encoding')).toBe(false);
  expect(await res.text()).toBe('{"ok":true}');
});
