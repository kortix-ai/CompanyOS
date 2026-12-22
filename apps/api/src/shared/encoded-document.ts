import type { Context, TypedResponse } from 'hono';
import { COMPRESSION_MIN_BYTES, negotiateEncoding } from './response-encoding';

/**
 * A large JSON body that is the same bytes for every caller, serialized and
 * compressed once. `middleware/compress.ts` compresses a body on every
 * request, which for a multi-megabyte document is most of the request (4 MB:
 * ~40 ms) for the same bytes each time.
 *
 * Only for a body with no caller data in it. It holds bytes, never a
 * response: status, cookies, cache policy, ETag and CORS stay per request.
 */
export interface EncodedDocument {
  readonly body: string;
  readonly encoded: Map<'gzip' | 'deflate', Promise<Blob>>;
}

export const encodedDocument = (body: string): EncodedDocument => ({ body, encoded: new Map() });

const documents = new WeakMap<object, EncodedDocument>();

/**
 * The document of an object that is replaced, never edited, when its content
 * changes. A replaced source takes its document with it.
 */
export function documentOf(source: object, serialize: () => string): EncodedDocument {
  let document = documents.get(source);
  if (!document) documents.set(source, (document = encodedDocument(serialize())));
  return document;
}

/** Preserve the JSON payload type when serving its pre-encoded document. */
export async function sendJsonDocument<T>(c: Context, source: object, data: T): Promise<Response & TypedResponse<T, 200, 'json'>> {
  const response = await sendDocument(c, documentOf(source, () => JSON.stringify(data)));
  return Object.assign(response, { _data: data, _status: 200 as const, _format: 'json' as const });
}

/** Answer 200 with the document, compressed as the client asked. */
export async function sendDocument(c: Context, { body, encoded }: EncodedDocument): Promise<Response> {
  const encoding = negotiateEncoding(c.req.header('accept-encoding'));
  // HEAD, a small body and the dev pretty-printer keep the normal path.
  if (!encoding || c.req.method !== 'GET' || body.length < COMPRESSION_MIN_BYTES || c.req.query('pretty') !== undefined) {
    return c.body(body, 200, { 'Content-Type': 'application/json' });
  }
  const headers = { 'Content-Type': 'application/json', 'Content-Encoding': encoding };
  const pending = encoded.get(encoding);
  if (!pending) {
    // Stream to the first reader at once; its first byte must not wait until
    // the whole document is compressed.
    const [first, copy] = new Blob([body]).stream().pipeThrough(new CompressionStream(encoding)).tee();
    const fill = new Response(copy).blob();
    encoded.set(encoding, fill);
    void fill.catch(() => encoded.delete(encoding));
    return c.body(first, 200, headers);
  }
  // Bun gives a direct Blob stream a Content-Length; the TransformStream keeps
  // the chunked framing of the compression middleware.
  return c.body((await pending).stream().pipeThrough(new TransformStream()), 200, headers);
}
