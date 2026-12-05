/**
 * Platinum Browsers, the part the Browser connector uses (Platinum docs:
 * browsers.md, browsers-profiles.md, browsers-identity.md, browsers-manage.md).
 *
 * An account's web identity lives in Platinum: a SEALED saved profile
 * (`exportable: false`: no key, Kortix's included, can download its cookies)
 * and the machine drawn from it. Every browser Kortix opens is restricted CDP
 * (`cdp_access: restricted`: its CDP clients drive pages but cannot read
 * cookies or stored data) and leaves through the managed residential proxy in
 * the account's country.
 *
 * The org is the sandbox org (PLATINUM_API_URL / PLATINUM_API_KEY): a browser is
 * a sandbox there, so its proxy charges arrive in the same billing feed as every
 * sandbox's (billing/services/residential-proxy-charges.ts).
 */
import { config } from '../../../config';
import { awaitPlatinumWriteSlot } from '../../../shared/platinum-write-lane';

/** A refusal or failure from Platinum, with its `code` when the body named one. */
export class BrowserPlatformError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'BrowserPlatformError';
  }
}

/** What Platinum reports a browser has used (GET /v1/browsers/:id `usage`, an estimate). */
export interface BrowserUsage {
  running_seconds: number;
  residential_bytes: number;
}

export interface PlatinumBrowser {
  id: string;
  status: string;
  /** The browser's sandbox: the id Platinum's billing events name. */
  sandbox_id?: string | null;
  cdp_url?: string;
  cdp_url_expires_at?: string;
  usage?: BrowserUsage | null;
}

export interface LiveLink {
  id: string;
  url: string;
  expires_at: string;
}

export interface SavedProfile {
  cookie_count: number;
  origins: string[];
}

export interface CreateBrowserInput {
  profileId: string;
  country: string;
  maxDurationMinutes: number;
  metadata: Record<string, string>;
  /** Sent again on a retry, it answers the same browser: `409 in_progress` while it starts. */
  idempotencyKey: string;
  /** How long this call waits. A cold start can take a minute; the create goes on in Platinum. */
  waitMs: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** Statuses of a browser that still exists and may run again. */
export const LIVE_BROWSER_STATUSES: ReadonlySet<string> = new Set(['starting', 'running', 'unresponsive', 'resuming']);

/** True when this deployment has a Platinum org: browsers are created there. */
export function browsersConfigured(): boolean {
  return Boolean(config.PLATINUM_API_URL && config.PLATINUM_API_KEY);
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: Fetch = (input, init) => fetch(input, init);
/** Tests replace the transport; never called in production. */
export function setPlatinumBrowsersFetchForTests(fn: Fetch | null): void {
  fetchImpl = fn ?? ((input, init) => fetch(input, init));
}

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  opts: { timeoutMs?: number; idempotencyKey?: string; okStatuses?: number[] } = {},
): Promise<{ status: number; body: T }> {
  const base = (config.PLATINUM_API_URL || '').replace(/\/+$/, '');
  const key = config.PLATINUM_API_KEY || '';
  if (!base || !key) throw new BrowserPlatformError('Platinum is not configured', 503, 'browsers_not_configured');
  await awaitPlatinumWriteSlot(method);
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, 'User-Agent': 'kortix-api/browser-connector' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  let res: Response;
  try {
    res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new BrowserPlatformError(
      timedOut ? `Platinum did not answer ${method} ${pathLabel(path)} in time` : 'Platinum is unreachable',
      timedOut ? 504 : 502,
      timedOut ? 'platinum_timeout' : 'platinum_unreachable',
    );
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok && !(opts.okStatuses ?? []).includes(res.status)) {
    const record = (parsed && typeof parsed === 'object' ? parsed : {}) as { error?: unknown; code?: unknown };
    const message = typeof record.error === 'string' ? record.error : `HTTP ${res.status}`;
    throw new BrowserPlatformError(
      `Platinum ${method} ${pathLabel(path)}: ${message}`,
      res.status,
      typeof record.code === 'string' ? record.code : null,
    );
  }
  return { status: res.status, body: parsed as T };
}

/** A path for messages and logs: Platinum ids become their kind, query strings go. */
function pathLabel(path: string): string {
  return (path.split('?')[0] ?? path).replace(/\/(brw|bpf|sbx|lvl)_[A-Za-z0-9]+/g, '/$1_…');
}

/** A sealed profile for one Browser account. */
export async function createProfile(input: { name: string; metadata: Record<string, string> }): Promise<{ id: string }> {
  const res = await call<{ id: string }>('POST', '/v1/browsers/profiles', { name: input.name, exportable: false, metadata: input.metadata });
  return { id: res.body.id };
}

/** Delete a saved profile. A profile already gone counts as deleted. */
export async function deleteProfile(profileId: string): Promise<void> {
  await call('DELETE', `/v1/browsers/profiles/${encodeURIComponent(profileId)}`, undefined, { okStatuses: [404] });
}

/**
 * A restricted-CDP browser from the account's profile, leaving through the
 * managed residential proxy in the account's country, with a fingerprint of
 * that country. Platinum deletes it at `max_duration_minutes` if Kortix never
 * does (a crashed API, a lost answer).
 */
export async function createBrowser(input: CreateBrowserInput): Promise<PlatinumBrowser> {
  const res = await call<PlatinumBrowser>(
    'POST',
    '/v1/browsers',
    {
      profile_id: input.profileId,
      cdp_access: 'restricted',
      proxy: { type: 'managed', country: input.country },
      fingerprint: { country: input.country },
      max_duration_minutes: input.maxDurationMinutes,
      on_expire: 'delete',
      metadata: input.metadata,
    },
    { timeoutMs: input.waitMs, idempotencyKey: input.idempotencyKey },
  );
  return res.body;
}

/** A create that is still starting: Platinum is still on it (`409 in_progress`), or this call stopped waiting. */
export function stillStarting(error: unknown): boolean {
  return error instanceof BrowserPlatformError && (error.code === 'in_progress' || error.code === 'platinum_timeout');
}

/**
 * A browser that exists but cannot take a link yet: Chromium restarting
 * (`503 browser_not_ready`, it comes back within a minute) or still starting or
 * resuming (`409 browser_not_running`). Retry; never tear it down for this.
 */
export function notReadyYet(error: unknown): boolean {
  return (
    error instanceof BrowserPlatformError &&
    (error.code === 'browser_not_ready' || error.code === 'browser_not_running' || error.code === 'platinum_timeout')
  );
}

/** Every browser tagged with these metadata pairs (deleted ones included), newest first. */
export async function listBrowsers(metadata: Record<string, string>): Promise<PlatinumBrowser[]> {
  const query = new URLSearchParams({ limit: '50' });
  for (const [k, v] of Object.entries(metadata)) query.set(`metadata[${k}]`, v);
  const res = await call<{ rows?: PlatinumBrowser[] }>('GET', `/v1/browsers?${query}`);
  return Array.isArray(res.body?.rows) ? res.body.rows : [];
}

/** The browser, or null when Platinum no longer has it. */
export async function getBrowser(browserId: string): Promise<PlatinumBrowser | null> {
  const res = await call<PlatinumBrowser>('GET', `/v1/browsers/${encodeURIComponent(browserId)}`, undefined, { okStatuses: [404] });
  return res.status === 404 ? null : res.body;
}

/** Delete a browser. One already gone counts as deleted. */
export async function deleteBrowser(browserId: string): Promise<void> {
  await call('DELETE', `/v1/browsers/${encodeURIComponent(browserId)}`, undefined, { okStatuses: [404], timeoutMs: 60_000 });
}

/**
 * Save the running browser into the profile; the answer names counts and origins, never values.
 * TODO(platinum ask: guarded save, `save-profile {require_origins}`): a save replaces the
 * profile even when the browser holds no sign-in; callers check `cookie_count` after.
 */
export async function saveProfile(browserId: string, profileId: string): Promise<SavedProfile> {
  const res = await call<Partial<SavedProfile>>(
    'POST',
    `/v1/browsers/${encodeURIComponent(browserId)}/save-profile`,
    { profile_id: profileId },
    { timeoutMs: 60_000 },
  );
  return {
    cookie_count: Number(res.body?.cookie_count ?? 0),
    origins: Array.isArray(res.body?.origins) ? res.body.origins.map(String) : [],
  };
}

/** A fresh CDP URL for the lease holder. Minting wakes nothing; connecting does. */
export async function mintCdpUrl(browserId: string, ttlSeconds: number): Promise<{ cdp_url: string; expires_at: string }> {
  const res = await call<{ cdp_url: string; expires_at: string }>('POST', `/v1/browsers/${encodeURIComponent(browserId)}/cdp-url`, {
    ttl_seconds: ttlSeconds,
  });
  return res.body;
}

/**
 * A `drive` live link for the person signing in: tabs and an address bar, no script, no cookies.
 * TODO(platinum ask: `allowed_origins` on live links): the person can browse any public site
 * from the account's browser until the link or the lease ends.
 */
export async function mintDriveLink(browserId: string, ttlSeconds: number): Promise<LiveLink> {
  const res = await call<LiveLink>('POST', `/v1/browsers/${encodeURIComponent(browserId)}/live-url`, { mode: 'drive', ttl_seconds: ttlSeconds });
  return res.body;
}

/**
 * Open `url` in the browser's first page over its CDP URL (restricted CDP
 * allows navigation). Used before a person gets the live link, so the view
 * opens on the sign-in page instead of a blank tab.
 * TODO(platinum ask: `start_url` on create): drop this CDP round trip when create opens the page.
 */
export async function openPage(cdpUrl: string, url: string, timeoutMs = 15_000, opts: { onlyIfBlank?: boolean } = {}): Promise<void> {
  const ws = new WebSocket(cdpUrl);
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  ws.onmessage = (event) => {
    let message: { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message ?? 'CDP error'));
    else waiter.resolve(message.result ?? {});
  };
  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('the browser did not accept the CDP connection'));
  });
  const work = (async () => {
    await opened;
    const { targetInfos } = (await send('Target.getTargets')) as { targetInfos?: Array<{ targetId: string; type: string; url?: string }> };
    const first = targetInfos?.find((t) => t.type === 'page');
    // A person may be half-way through a sign-in: only a blank tab is navigated again.
    if (opts.onlyIfBlank && first && first.url && !/^(about:blank|chrome:\/\/newtab)/.test(first.url)) return;
    let targetId = first?.targetId;
    if (!targetId) targetId = String(((await send('Target.createTarget', { url: 'about:blank' })) as { targetId?: string }).targetId ?? '');
    const { sessionId } = (await send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId?: string };
    await send('Page.navigate', { url }, sessionId);
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the browser did not open the page in time')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    for (const waiter of pending.values()) waiter.reject(new Error('closed'));
    pending.clear();
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
}
