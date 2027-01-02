import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

/** Classify disconnects at the inbound read, never at an upstream operation. */
export async function readUploadBody(c: Context): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return new Uint8Array(await c.req.arrayBuffer());
  } catch (error) {
    if (!c.req.raw.signal.aborted || !(error instanceof DOMException) || error.name !== 'AbortError') throw error;
    throw new HTTPException(400, {
      res: Response.json({ error: true, message: 'Client disconnected', status: 400, code: 'request_aborted' }, { status: 400 }),
    });
  }
}
