/**
 * A fake Platinum for the config volume's read routes, served at `fetch`:
 * files per version (`GET …/files/content?path&at`), listings
 * (`GET …/files?path&recursive&at`) and the version list (`GET …/commits`,
 * `GET …/commits/:id`). For database integration tests of the
 * compiled config cache: no network, no key, no real sleep.
 *
 * Answers as Platinum does: `404 volume_not_found`, `404 commit_not_found`,
 * `404 path_not_found` (a missing file, or a listing of a missing folder),
 * `409 not_a_directory` (a listing of a file), `400 bad_request` (its path
 * rule: a NUL byte, a path over 4,096 bytes, a name over 255 bytes).
 * `inject` answers a matching call instead (a fault); `gate` holds every call
 * until the test releases it.
 *
 * A listing names each file's `mtime` as a filesystem would: the minute of
 * the oldest version since which the file has held the same content (the same
 * string, or the same `Uint8Array` object), so a file a version leaves keeps
 * its time. A path in `unsized` is listed with no size, one in `untimed`
 * with no time.
 */
import { config } from '../../config';

const PT = 'https://api.platinum.test';

export interface FakePlatinum {
  /** Volume id → version id → path (no leading `/`) → content. */
  volumes: Map<string, Map<string, Map<string, string | Uint8Array>>>;
  /** Every call, as `<route> <path>` (`content /kortix.yaml`, `list /`). */
  calls: string[];
  /** Every call with the version it named (`at`), in call order. */
  reads: Array<{ route: string; path: string; at: string | null }>;
  /** Path (no leading `/`) → permission bits the listing names; a path not here is listed with no mode. */
  modes: Map<string, number>;
  /** Paths (no leading `/`) a listing names with no size. */
  unsized: Set<string>;
  /** Paths (no leading `/`) a listing names with no modification time. */
  untimed: Set<string>;
  /** When true, every call takes one macrotask, so calls made at once overlap. */
  slow: boolean;
  /** The most calls in flight at once since `resetInFlight()`. */
  readonly maxInFlight: number;
  resetInFlight(): void;
  /** Answer the first call that matches, `times` times, with `status` and `code`. */
  inject(match: RegExp, status: number, code: string, times?: number): void;
  /** Drop every injected fault. */
  clearFaults(): void;
  /** Hold every call until `release()`; `pending()` counts the held ones. */
  gate(): { pending: () => number; release: () => void };
  install(): void;
  uninstall(): void;
}

/**
 * Platinum's version routes over `ids` (oldest first): `GET …/commits?limit&before`
 * lists newest first, older than `before`; `GET …/commits/:id` answers one.
 * Version `i` was made at minute `i` of 2026-01-01; it names no author and no
 * message, as production Platinum.
 */
function commitsAnswer(ids: string[], id: string | undefined, query: URLSearchParams): Response {
  const commit = (i: number) => ({
    id: ids[i]!,
    kind: 'commit',
    author: { kind: 'system', id: null },
    on_behalf_of: null,
    message: null,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    parent_id: i > 0 ? ids[i - 1]! : null,
  });
  if (id !== undefined) {
    const i = ids.indexOf(id);
    return i < 0 ? Response.json({ error: 'commit_not_found', code: 'commit_not_found' }, { status: 404 }) : Response.json(commit(i));
  }
  const before = query.get('before');
  const end = before ? ids.indexOf(before) : ids.length;
  const limit = Number(query.get('limit') ?? 100);
  const listed = ids.slice(0, Math.max(end, 0)).map((_, i) => commit(i)).reverse().slice(0, limit);
  return Response.json({ commits: listed });
}

export function fakePlatinum(): FakePlatinum {
  const volumes = new Map<string, Map<string, Map<string, string | Uint8Array>>>();
  const calls: string[] = [];
  const reads: Array<{ route: string; path: string; at: string | null }> = [];
  const modes = new Map<string, number>();
  const unsized = new Set<string>();
  const untimed = new Set<string>();
  let inFlight = 0;
  let maxInFlight = 0;
  const state = { slow: false };
  let faults: Array<{ match: RegExp; status: number; code: string; times: number }> = [];
  let held: Array<() => void> | null = null;
  const realFetch = globalThis.fetch;
  const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };
  const refuse = (status: number, code: string) => Response.json({ error: code, code }, { status });
  const size = (body: string | Uint8Array) => (typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);

  async function handle(url: URL, method: string): Promise<Response> {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (state.slow) await new Promise((resolve) => setTimeout(resolve, 0));
      return await answer(url, method);
    } finally {
      inFlight--;
    }
  }

  async function answer(url: URL, method: string): Promise<Response> {
    const [, , , volumeId, ...rest] = url.pathname.split('/').map(decodeURIComponent); // /v1/volumes/<id>/…
    const route = rest.join('/') === 'files/content' ? 'content' : rest.join('/') === 'files' ? 'list' : 'other';
    const path = url.searchParams.get('path') ?? '/';
    const call = `${route} ${path}`;
    calls.push(call);
    reads.push({ route, path, at: url.searchParams.get('at') });
    if (held) await new Promise<void>((resolve) => held!.push(resolve));
    const fault = faults.find((f) => f.times > 0 && f.match.test(call));
    if (fault) {
      fault.times--;
      return refuse(fault.status, fault.code);
    }
    const versions = volumes.get(volumeId ?? '');
    if (!versions) return refuse(404, 'volume_not_found');
    if (rest[0] === 'commits' && method === 'GET') return commitsAnswer([...versions.keys()], rest[1], url.searchParams);
    const files = versions.get(url.searchParams.get('at') ?? '');
    if (!files) return refuse(404, 'commit_not_found');
    if (method !== 'GET') return refuse(400, 'unhandled');
    if (path.includes('\0') || Buffer.byteLength(path) > 4096 || path.split('/').some((name) => Buffer.byteLength(name) > 255)) return refuse(400, 'bad_request');
    if (route === 'content') {
      const body = files.get(path.replace(/^\//, ''));
      return body === undefined ? refuse(404, 'path_not_found') : new Response(body as BodyInit);
    }
    if (route === 'list') {
      const folder = path.replace(/^\/+|\/+$/g, '');
      if (files.has(folder)) return refuse(409, 'not_a_directory');
      const under = folder ? `${folder}/` : '';
      const recursive = url.searchParams.get('recursive') === 'true';
      const inside = [...files].filter(([p]) => p.startsWith(under));
      if (folder && inside.length === 0) return refuse(404, 'path_not_found');
      const order = [...versions.values()];
      const mtime = (p: string, body: string | Uint8Array) => {
        let i = order.indexOf(files);
        while (i > 0 && order[i - 1]!.get(p) === body) i -= 1;
        return Date.UTC(2026, 0, 1, 0, i + 1);
      };
      const entries = inside
        .filter(([p]) => recursive || !p.slice(under.length).includes('/'))
        .map(([p, body]) => ({
          path: `/${p}`,
          type: 'file',
          ...(unsized.has(p) ? {} : { size: size(body) }),
          ...(untimed.has(p) ? {} : { mtime: mtime(p, body) }),
          ...(modes.has(p) ? { mode: modes.get(p) } : {}),
        }));
      return Response.json({ entries, next_cursor: null });
    }
    return refuse(400, 'unhandled');
  }

  return {
    volumes,
    calls,
    reads,
    modes,
    unsized,
    untimed,
    get slow() {
      return state.slow;
    },
    set slow(value: boolean) {
      state.slow = value;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    resetInFlight() {
      maxInFlight = inFlight;
    },
    inject(match, status, code, times = 1) {
      faults.push({ match, status, code, times });
    },
    clearFaults() {
      faults = [];
    },
    gate() {
      held = [];
      const queue = held;
      return {
        pending: () => queue.length,
        release: () => {
          held = null;
          for (const go of queue.splice(0)) go();
        },
      };
    },
    install() {
      config.PLATINUM_API_URL = PT;
      config.PLATINUM_API_KEY = 'pt_synthetic_config_compiled';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.origin !== PT) return realFetch(input, init);
        return handle(url, (init?.method ?? 'GET').toUpperCase());
      }) as typeof fetch;
    },
    uninstall() {
      globalThis.fetch = realFetch;
      config.PLATINUM_API_URL = original.PLATINUM_API_URL;
      config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
      faults = [];
    },
  };
}

/**
 * A synthetic workspace whose config volume holds `versions` (version id →
 * path → content) in `fake`; its head is the last version.
 */
export async function workspaceWithVolume(
  fake: FakePlatinum,
  label: string,
  versions: Record<string, Record<string, string | Uint8Array>>,
) {
  const { seedProject } = await import('./integration-fixtures');
  const { insertConfigVolumeRow } = await import('../../projects/config-volume/rows');
  const { findConfigVolume } = await import('../../projects/config-volume');
  const p = await seedProject(label);
  const volumeId = `vol_${label.replace(/[^a-z0-9]/g, '')}`;
  fake.volumes.set(volumeId, new Map(Object.entries(versions).map(([id, files]) => [id, new Map(Object.entries(files))])));
  await insertConfigVolumeRow({ projectId: p.project_id, volumeId, headVersionId: Object.keys(versions).at(-1) ?? null, region: null });
  const cv = (await findConfigVolume(p.project_id))!;
  return { projectId: p.project_id, cv };
}
