/**
 * The Platinum Managed PI REST API (`/v1/agents`, `/v1/sessions`, `/v1/secrets`)
 * as this API calls it. Its own base and key: MANAGED_PI_API_URL /
 * MANAGED_PI_API_KEY, else Platinum's (PLATINUM_API_URL / PLATINUM_API_KEY).
 * The key never leaves this module.
 */
import { config } from '../../../config';

export class ManagedPiHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'ManagedPiHttpError';
  }
}

function base(): string {
  const url = config.MANAGED_PI_API_URL || config.PLATINUM_API_URL;
  if (!url) throw new Error('Managed PI needs MANAGED_PI_API_URL or PLATINUM_API_URL');
  return url.replace(/\/+$/, '');
}

function key(): string {
  const k = config.MANAGED_PI_API_KEY || config.PLATINUM_API_KEY;
  if (!k) throw new Error('Managed PI needs MANAGED_PI_API_KEY or PLATINUM_API_KEY');
  return k;
}

/** One call. The response as it came: streams and their status are the caller's. */
export function managedPiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${key()}`);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${base()}${path}`, { ...init, headers });
}

/** One JSON call; a non-2xx answer throws ManagedPiHttpError with Platinum's code and words. */
export async function managedPiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await managedPiFetch(path, { ...init, signal: init.signal ?? AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const b = (body && typeof body === 'object' ? body : {}) as { code?: unknown; error?: unknown };
    const code = typeof b.code === 'string' ? b.code : null;
    const words = typeof b.error === 'string' ? b.error : String(text).slice(0, 300);
    throw new ManagedPiHttpError(res.status, code, `Managed PI ${init.method ?? 'GET'} ${path} -> ${res.status}${code ? ` ${code}` : ''}: ${words}`);
  }
  return body as T;
}

/** A Platinum session as `GET /v1/sessions/:id` answers it (the fields this API reads). */
export interface ManagedPiSession {
  id: string;
  agent: { id: string; version: number };
  worker_status: string;
  status: string;
  last_event_seq: number;
  error: string | null;
  created_at: string;
}

export interface ManagedPiAgent {
  id: string;
  version: number;
}
