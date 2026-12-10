import { beforeEach, expect, mock, test } from 'bun:test';
import type { DriveVolume } from '../drives/volumes';

// A fake storage: the head line of commits, the entry as each commit saw it,
// and a PUT that honors If-Match the way storage does (412 on a stale version).
interface Snap { version: string; text: string }
const PATH = '/Artifacts/deck/index.html';
let head: Array<{ id: string; kind: string; entry: Snap }>;
let writes: Array<{ ifMatch: string | null; text: string }>;
const volume: DriveVolume = { name: 'entry-write-test', region: null, unfenced: true };
const current = () => head[0]!.entry;
const at = (id: string | null) => (id ? head.find((c) => c.id === id)?.entry : current());

const realPlatinum = await import('../shared/platinum');
mock.module('../shared/platinum', () => ({
  ...realPlatinum,
  isPlatinumConfigured: () => true,
  platinumRegionControlPlane: () => null,
  platinumFetch: async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, 'https://storage.example.test');
    const snap = at(url.searchParams.get('at'));
    if (url.pathname.endsWith('/commits')) return Response.json({ commits: head.map(({ id, kind }) => ({ id, kind, created_at: '2026-12-10T00:00:00Z' })) });
    if (url.pathname.endsWith('/files/stat')) {
      if (!snap) return Response.json({ error: 'gone', code: 'path_not_found' }, { status: 404 });
      return Response.json({ path: PATH, type: 'file', size: snap.text.length, mtime: 1, version: snap.version });
    }
    if (url.pathname.endsWith('/files/content') && (init.method ?? 'GET') === 'GET') return new Response(snap!.text);
    if (url.pathname.endsWith('/files/content') && init.method === 'PUT') {
      const ifMatch = new Headers(init.headers).get('if-match');
      const text = new TextDecoder().decode(init.body as Uint8Array);
      writes.push({ ifMatch, text });
      if (ifMatch && ifMatch !== current().version) return Response.json({ error: 'stale', code: 'precondition_failed' }, { status: 412 });
      const id = `W${writes.length}`;
      head.unshift({ id: `vc_${id}`, kind: 'api', entry: { version: id, text } });
      return Response.json({ path: PATH, size: text.length, version: id });
    }
    throw new Error(`Unexpected storage request: ${url.pathname}`);
  },
}));
const { writeEntryOnBase } = await import('./entry-write');
const bytes = (s: string) => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;

beforeEach(() => {
  writes = [];
  // The API saved v1 (A1). A mounted box then committed the same bytes as its
  // own write (side S1), and the merge made S1 the entry's version.
  head = [
    { id: 'vc_M1', kind: 'merge', entry: { version: 'S1', text: 'deck v1' } },
    { id: 'vc_A1', kind: 'api', entry: { version: 'A1', text: 'deck v1' } },
  ];
});

test('a save on a version a mounted box re-committed with the same bytes lands', async () => {
  const written = await writeEntryOnBase(volume, PATH, bytes('deck v2'), 'A1');
  expect(writes.map((w) => w.ifMatch)).toEqual(['A1', 'S1']);
  expect(current().text).toBe('deck v2');
  expect(written.version).toBe('W2');
});

test('a save on a version someone changed since still refuses (409 file_changed)', async () => {
  head.unshift({ id: 'vc_A2', kind: 'api', entry: { version: 'A2', text: 'deck by the agent' } });
  await expect(writeEntryOnBase(volume, PATH, bytes('deck v2'), 'A1')).rejects.toMatchObject({ status: 409, code: 'file_changed' });
  expect(current().text).toBe('deck by the agent');
  expect(writes.map((w) => w.ifMatch)).toEqual(['A1']);
});

test('a base version no recent head commit carries refuses', async () => {
  await expect(writeEntryOnBase(volume, PATH, bytes('deck v2'), 'unknown')).rejects.toMatchObject({ code: 'file_changed' });
  expect(current().text).toBe('deck v1');
});

test('a save on the current version writes once', async () => {
  await writeEntryOnBase(volume, PATH, bytes('deck v2'), 'S1');
  expect(writes.map((w) => w.ifMatch)).toEqual(['S1']);
});
