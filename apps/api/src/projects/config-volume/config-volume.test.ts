/**
 * The config volume module against a fake Platinum (an in-memory block volume
 * store answering the volumes API) and an in-memory `config_volumes` row
 * store. No network, no key, no database: the table itself is covered by
 * src/__tests__/integration-config-volume-rows.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';

// ─── fake Platinum ──────────────────────────────────────────────────────────

interface Commit {
  id: string;
  kind: string;
  files: Map<string, Uint8Array>;
  on_behalf_of: { kind: string; id: string; label: string } | null;
  message: string | null;
  created_at: string;
}
interface Volume { id: string; name: string; commits: Commit[] }
interface Upload { volume: Volume; files: Array<{ path: string; blocks: string[] }>; said: Pick<Commit, 'on_behalf_of' | 'message'>; done: boolean }

let volumes = new Map<string, Volume>();
let uploads = new Map<string, Upload>();
let blocks = new Map<string, Uint8Array>();
let seq = 0;
let requests: string[] = [];
/** Answer a request before the fake handles it; `land` handles it first and answers the fault after. */
let faults: Array<{ match: RegExp; status: number; code: string; land?: boolean }> = [];

const json = (body: unknown, status = 200) => Response.json(body, { status });
const refuse = (status: number, code: string) => json({ error: code, code }, status);
const headOf = (vol: Volume) => vol.commits.at(-1)!;
const commitId = () => `vc_${String(++seq).padStart(8, '0')}`;

function find(ref: string): Volume | undefined {
  return volumes.get(ref) ?? [...volumes.values()].find((v) => v.id === ref);
}

function commit(vol: Volume, kind: string, files: Map<string, Uint8Array>, said: Pick<Commit, 'on_behalf_of' | 'message'>): Commit {
  const c: Commit = { id: commitId(), kind, files, ...said, created_at: new Date(Date.now() + seq).toISOString() };
  vol.commits.push(c);
  return c;
}

function handle(method: string, url: URL, body: string): Response {
  const parts = url.pathname.split('/').slice(3).map(decodeURIComponent); // after /v1/volumes
  const vol = parts[0] ? find(parts[0]) : undefined;
  const rest = parts.slice(1).join('/');
  const at = url.searchParams.get('at');
  if (method === 'PUT' && parts.length === 1) {
    if (vol) return json({ id: vol.id, type: 'block', head_commit_id: headOf(vol).id });
    const created: Volume = { id: `vol_${parts[0]!.replace(/[^a-z0-9]/g, '').slice(-12)}${++seq}`, name: parts[0]!, commits: [] };
    expect(JSON.parse(body)).toEqual({ sync_mode: 'drive', type: 'block' });
    commit(created, 'create', new Map(), { on_behalf_of: null, message: null });
    volumes.set(created.name, created);
    return json({ id: created.id, type: 'block', head_commit_id: headOf(created).id }, 201);
  }
  if (!vol) return refuse(404, 'volume_not_found');
  const version = (ref: string | null) => (ref ? vol.commits.find((c) => c.id === ref) : headOf(vol));
  if (method === 'GET' && parts.length === 1) return json({ id: vol.id, type: 'block', head_commit_id: headOf(vol).id });
  if (method === 'DELETE' && parts.length === 1) {
    volumes.delete(vol.name);
    return new Response(null, { status: 204 });
  }
  if (method === 'POST' && rest === 'files/upload') {
    const plan = JSON.parse(body) as { files: Array<{ path: string; blocks: string[] }>; on_behalf_of?: Commit['on_behalf_of']; message?: string; base?: string };
    expect(plan.base).toBeUndefined();
    const id = `up_${++seq}`;
    uploads.set(id, { volume: vol, files: plan.files, said: { on_behalf_of: plan.on_behalf_of ?? null, message: plan.message ?? null }, done: false });
    return json({ upload_id: id, missing: [...new Set(plan.files.flatMap((f) => f.blocks))].filter((b) => !blocks.has(b)) });
  }
  const upload = parts[3] ? uploads.get(parts[3]) : undefined;
  if (method === 'PUT' && rest.startsWith('files/upload/') && rest.includes('/blocks/')) {
    if (!upload || upload.done) return refuse(404, 'not_found');
    blocks.set(parts[5]!, new Uint8Array(Buffer.from(body, 'latin1')));
    return new Response(null, { status: 204 });
  }
  if (method === 'DELETE' && rest.startsWith('files/upload/')) {
    uploads.delete(parts[3]!);
    return json({ upload_id: parts[3] });
  }
  if (method === 'POST' && rest.endsWith('/commit')) {
    if (!upload || upload.done) return refuse(404, 'not_found');
    upload.done = true;
    const files = new Map(headOf(vol).files);
    for (const f of upload.files) files.set(f.path, Buffer.concat(f.blocks.map((b) => blocks.get(b)!)));
    const unchanged = files.size === headOf(vol).files.size && [...files].every(([p, b]) => Buffer.compare(Buffer.from(b), Buffer.from(headOf(vol).files.get(p) ?? [])) === 0);
    if (unchanged) return json({ commit_id: headOf(vol).id, outcome: 'noop', head_commit_id: headOf(vol).id });
    const c = commit(vol, 'write', files, upload.said);
    return json({ commit_id: c.id, outcome: 'fast', head_commit_id: c.id });
  }
  if (method === 'DELETE' && rest === 'files') {
    const path = url.searchParams.get('path')!;
    if (!headOf(vol).files.has(path)) return refuse(404, 'path_not_found');
    const files = new Map(headOf(vol).files);
    files.delete(path);
    const q = url.searchParams;
    const said = { on_behalf_of: q.get('on_behalf_of_kind') ? { kind: q.get('on_behalf_of_kind')!, id: q.get('on_behalf_of_id')!, label: q.get('on_behalf_of_label')! } : null, message: q.get('message') };
    const c = commit(vol, 'write', files, said);
    return json({ commit_id: c.id, outcome: 'fast', head_commit_id: c.id });
  }
  if (method === 'GET' && rest === 'files/content') {
    const c = version(at);
    const bytes = c?.files.get(url.searchParams.get('path')!);
    return bytes ? new Response(Buffer.from(bytes)) : refuse(404, 'path_not_found');
  }
  if (method === 'GET' && rest === 'files') {
    const c = version(at);
    if (!c) return refuse(404, 'not_found');
    const root = url.searchParams.get('path')!;
    const under = root === '/' ? '/' : `${root}/`;
    const entries = [...c.files].filter(([p]) => p.startsWith(under)).map(([path, b]) => ({ path, type: 'file', size: b.byteLength, mtime: 0 }));
    return entries.length || root === '/' ? json({ entries, next_cursor: null }) : refuse(404, 'path_not_found');
  }
  if (method === 'GET' && rest === 'commits') {
    const serialize = (c: Commit) => ({ id: c.id, kind: c.kind, author: { kind: 'api_key', id: 'key_test' }, on_behalf_of: c.on_behalf_of, message: c.message, created_at: c.created_at, on_head: true });
    return json({ commits: [...vol.commits].reverse().slice(0, Number(url.searchParams.get('limit') ?? 100)).map(serialize) });
  }
  if (method === 'POST' && rest === 'restore') {
    const b = JSON.parse(body) as { to: string; on_behalf_of?: Commit['on_behalf_of']; message?: string };
    const to = version(b.to);
    if (!to) return refuse(404, 'commit_not_found');
    const c = commit(vol, 'restore', new Map(to.files), { on_behalf_of: b.on_behalf_of ?? null, message: b.message ?? null });
    return json({ id: c.id, kind: 'restore', author: { kind: 'api_key', id: 'key_test' }, on_behalf_of: c.on_behalf_of, message: c.message, created_at: c.created_at });
  }
  return refuse(400, 'unhandled');
}

const realPlatinum = await import('../../shared/platinum');
mock.module('../../shared/platinum', () => ({
  ...realPlatinum,
  isPlatinumConfigured: () => true,
  platinumRegionControlPlane: () => null,
  platinumFetch: async (path: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const url = new URL(path, 'https://platinum.invalid');
    requests.push(`${method} ${url.pathname}`);
    const body = init.body instanceof Uint8Array ? Buffer.from(init.body).toString('latin1') : typeof init.body === 'string' ? init.body : '';
    const fault = faults.find((f) => f.match.test(`${method} ${url.pathname}`));
    if (fault) {
      faults = faults.filter((f) => f !== fault);
      if (fault.land) handle(method, url, body);
      return refuse(fault.status, fault.code);
    }
    return handle(method, url, body);
  },
}));

// ─── in-memory config_volumes rows ───────────────────────────────────────────

type Row = { projectId: string; volumeId: string; headVersionId: string | null; region: string | null; createdAt: Date };
let rows = new Map<string, Row>();
let failHeadUpdates = 0;
mock.module('./rows', () => ({
  findConfigVolumeRow: async (projectId: string) => (rows.has(projectId) ? { ...rows.get(projectId)! } : null),
  insertConfigVolumeRow: async (row: Omit<Row, 'createdAt'>) => {
    await Promise.resolve();
    if (rows.has(row.projectId)) return null;
    const created = { ...row, createdAt: new Date() };
    rows.set(row.projectId, created);
    return { ...created };
  },
  moveConfigVolumeHead: async (projectId: string, from: string | null, to: string) => {
    if (failHeadUpdates > 0) {
      failHeadUpdates--;
      throw new Error('connection terminated');
    }
    const row = rows.get(projectId);
    if (!row || row.headVersionId !== from) return false;
    row.headVersionId = to;
    return true;
  },
}));

// The project read of ensureConfigVolume: a project with no region flag.
const projectRead = { select: () => projectRead, from: () => projectRead, where: () => projectRead, limit: async () => [{ metadata: {} }] };
const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({ ...realDb, db: projectRead }));

const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
const cv = await import('./index');
const { RepoFileNotFoundError } = await import('../git/files');

const PROJECT = '00000000-0000-4000-a000-0000000c0f01';
const person = { kind: 'person' as const, id: 'user-1', label: 'Example User' };
const agent = { kind: 'agent' as const, id: 'session-1', label: 'Example Agent' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

beforeEach(() => {
  volumes = new Map();
  uploads = new Map();
  blocks = new Map();
  rows = new Map();
  requests = [];
  faults = [];
  failHeadUpdates = 0;
  seq = 0;
});
afterEach(() => sleep.mockClear());
afterAll(() => sleep.mockRestore());

const fileAt = (name: string, at: string, path: string) => Buffer.from(find(name)!.commits.find((c) => c.id === at)!.files.get(path) ?? []).toString();

describe('config volume', () => {
  test('get-or-create makes one block volume and one row, also when two requests race', async () => {
    const [a, b] = await Promise.all([cv.ensureConfigVolume(PROJECT), cv.ensureConfigVolume(PROJECT)]);
    expect(volumes.size).toBe(1);
    const vol = volumes.get(cv.configVolumeName(PROJECT))!;
    expect(vol.name).toBe('kc-0000000000004000a0000000000c0f01');
    expect(a.volume.name).toBe(vol.id);
    expect(b.volume.name).toBe(vol.id);
    expect(rows.get(PROJECT)).toMatchObject({ volumeId: vol.id, headVersionId: headOf(vol).id, region: null });
    const again = await cv.ensureConfigVolume(PROJECT);
    expect(again).toEqual({ projectId: PROJECT, volume: { name: vol.id, region: null, unfenced: true }, head: headOf(vol).id });
    // The third call read the row: no Platinum call.
    expect(requests.filter((r) => r.startsWith('PUT')).length).toBe(2);
  });

  test('a save is one version: the head moves in Postgres, and author and message ride on the commit', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const result = await cv.saveConfigVersion(volume, {
      files: [{ path: 'kortix.yaml', content: 'name: one\n' }, { path: 'agents/a.md', content: '# A\n' }],
      removes: [],
      author: person,
      message: 'First version',
    });
    const vol = volumes.get(cv.configVolumeName(PROJECT))!;
    expect(result).toMatchObject({ status: 'applied', version: { id: headOf(vol).id, author: person, message: 'First version' } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(vol).id);
    expect(volume.head).toBe(headOf(vol).id);
    expect(vol.commits.length).toBe(2);
    expect(headOf(vol)).toMatchObject({ on_behalf_of: { kind: 'person', id: 'user-1', label: 'Example User' }, message: 'First version' });
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('name: one\n');
    expect(await cv.readConfigTree(volume)).toEqual([
      { path: 'agents/a.md', type: 'file', size: 4 },
      { path: 'kortix.yaml', type: 'file', size: 10 },
    ]);
    expect(await cv.readConfigTree(volume, { prefix: 'agents/' })).toEqual([{ path: 'agents/a.md', type: 'file', size: 4 }]);
    expect(await cv.readConfigTree(volume, { prefix: 'agent' })).toEqual([]);
  });

  test('reads at an older version, lists versions newest first, and restores', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const one = await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'v: 1\n' }], removes: [], author: person, message: 'One' });
    const two = await cv.saveConfigVersion(volume, {
      files: [{ path: 'kortix.yaml', content: 'v: 2\n' }],
      removes: ['agents/missing.md'],
      author: agent,
      message: 'Two',
    });
    if (one.status !== 'applied' || two.status !== 'applied') throw new Error('not applied');
    expect(await cv.readConfigFile(volume, 'kortix.yaml', { at: one.version.id })).toBe('v: 1\n');
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('v: 2\n');
    await expect(cv.readConfigFile(volume, 'agents/missing.md')).rejects.toBeInstanceOf(RepoFileNotFoundError);

    const versions = await cv.listConfigVersions(volume);
    expect(versions.map((v) => [v.id, v.author?.label ?? null, v.message])).toEqual([
      [two.version.id, 'Example Agent', 'Two'],
      [one.version.id, 'Example User', 'One'],
      [versions[2]!.id, null, null],
    ]);

    const restored = await cv.restoreConfigVersion(volume, one.version.id, person, 'Back to one');
    expect(restored).not.toBe(two.version.id);
    expect(rows.get(PROJECT)!.headVersionId).toBe(restored);
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('v: 1\n');
    expect((await cv.listConfigVersions(volume, { limit: 1 }))[0]).toMatchObject({ id: restored, message: 'Back to one', author: { kind: 'person', id: 'user-1' } });
  });

  test('removals land after the files, each with the author, and Postgres moves once to the last', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    await cv.saveConfigVersion(volume, { files: [{ path: 'a.md', content: 'a' }, { path: 'b.md', content: 'b' }], removes: [], author: person, message: 'Add' });
    const result = await cv.saveConfigVersion(volume, { files: [{ path: 'c.md', content: 'c' }], removes: ['a.md'], author: agent, message: 'Swap' });
    const vol = volumes.get(cv.configVolumeName(PROJECT))!;
    expect(result.status === 'applied' && result.version.id).toBe(headOf(vol).id);
    expect([...headOf(vol).files.keys()].sort()).toEqual(['/b.md', '/c.md']);
    expect(headOf(vol)).toMatchObject({ on_behalf_of: { kind: 'agent', id: 'session-1', label: 'Example Agent' }, message: 'Swap' });
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(vol).id);
  });

  test('a stale base answers head_moved and saves nothing; a bad path saves nothing', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const base = volume.head!;
    await cv.saveConfigVersion(volume, { files: [{ path: 'a.md', content: 'a' }], removes: [], author: person, message: 'A' });
    const before = volumes.get(cv.configVolumeName(PROJECT))!.commits.length;
    expect(await cv.saveConfigVersion(volume, { files: [{ path: 'a.md', content: 'b' }], removes: [], base, author: person, message: 'B' })).toEqual({ status: 'head_moved' });
    await expect(cv.saveConfigVersion(volume, { files: [{ path: 'ok.md', content: 'x' }], removes: ['../escape'], author: person, message: 'C' })).rejects.toThrow('Invalid config path');
    expect(volumes.get(cv.configVolumeName(PROJECT))!.commits.length).toBe(before);
  });

  test('a read Platinum answers 409 index_pending right after a commit is retried', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'x' }], removes: [], author: person, message: 'X' });
    faults = [
      { match: /GET .*\/files\/content$/, status: 409, code: 'index_pending' },
      { match: /GET .*\/files\/content$/, status: 409, code: 'index_pending' },
      { match: /GET .*\/files$/, status: 409, code: 'index_pending' },
    ];
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('x');
    expect(await cv.readConfigTree(volume)).toEqual([{ path: 'kortix.yaml', type: 'file', size: 1 }]);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([250, 500, 250]);
  });

  test('a commit that landed but answered 503, then 404 on its retry, is settled by reading the head', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    // Platinum's `unavailable` 503 makes the client resend the commit; the
    // resend finds the upload gone (it landed) and answers 404.
    faults = [{ match: /POST .*\/commit$/, status: 503, code: 'unavailable', land: true }];
    const result = await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'landed' }], removes: [], author: person, message: 'Landed' });
    const vol = volumes.get(cv.configVolumeName(PROJECT))!;
    expect(requests.filter((r) => r.endsWith('/commit')).length).toBe(2);
    expect(vol.commits.length).toBe(2);
    expect(result).toMatchObject({ status: 'applied', version: { id: headOf(vol).id } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(vol).id);
    // Settled by the head, not by a second upload.
    expect(requests.filter((r) => r.endsWith('/files/upload')).length).toBe(1);
    expect(fileAt(vol.name, headOf(vol).id, '/kortix.yaml')).toBe('landed');
  });

  test('a commit that did not land and answered 503 is sent again once', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    faults = [{ match: /POST .*\/commit$/, status: 503, code: 'storage_unavailable' }];
    const result = await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'second try' }], removes: [], author: person, message: 'Retry' });
    const vol = volumes.get(cv.configVolumeName(PROJECT))!;
    expect(requests.filter((r) => r.endsWith('/files/upload')).length).toBe(2);
    expect(vol.commits.length).toBe(2);
    expect(result).toMatchObject({ status: 'applied', version: { id: headOf(vol).id } });
    expect(fileAt(vol.name, headOf(vol).id, '/kortix.yaml')).toBe('second try');
  });

  test('a failed block upload cancels the upload and stores nothing', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    faults = [
      { match: /PUT .*\/blocks\//, status: 400, code: 'bad_request' },
    ];
    await expect(cv.saveConfigVersion(volume, { files: [{ path: 'a.md', content: 'a' }], removes: [], author: person, message: 'A' })).rejects.toThrow();
    expect(requests).toContain(`DELETE /v1/volumes/${volume.volume.name}/files/upload/up_3`);
    expect(volumes.get(cv.configVolumeName(PROJECT))!.commits.length).toBe(1);
    expect(blocks.has(sha('a'))).toBe(false);
  });

  test('a save that landed while Postgres failed answers applied, and the next head read heals Postgres from Platinum', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const before = rows.get(PROJECT)!.headVersionId;
    failHeadUpdates = 1;
    const result = await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'landed' }], removes: [], author: person, message: 'Landed' });
    const vol = volumes.get(cv.configVolumeName(PROJECT))!;
    expect(result).toMatchObject({ status: 'applied', version: { id: headOf(vol).id } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(before);
    // The next read on this replica compares with Platinum and records its head.
    expect(await cv.readConfigHead(PROJECT)).toBe(headOf(vol).id);
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(vol).id);
  });

  test('a replica serves the Postgres head between checks and compares with Platinum after the interval', async () => {
    await cv.ensureConfigVolume(PROJECT);
    // Past every check an earlier test made on this replica.
    const t0 = Date.now() + 10 * cv.HEAD_CHECK_INTERVAL_MS;
    const first = await cv.readConfigHead(PROJECT, t0);
    expect(first).toBe(rows.get(PROJECT)!.headVersionId);
    // A write the row does not know (another replica's save whose Postgres update failed).
    const vol = volumes.get(cv.configVolumeName(PROJECT))!;
    commit(vol, 'write', new Map([['/x', new Uint8Array([1])]]), { on_behalf_of: null, message: null });
    expect(await cv.readConfigHead(PROJECT, t0 + cv.HEAD_CHECK_INTERVAL_MS - 1)).toBe(first);
    expect(await cv.readConfigHead(PROJECT, t0 + cv.HEAD_CHECK_INTERVAL_MS)).toBe(headOf(vol).id);
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(vol).id);
    expect(await cv.readConfigHead('00000000-0000-4000-a000-0000000c0f99')).toBeNull();
  });
});
