// A box that slept with an old copy of a file sends it back at its wake, and
// storage's merge keeps it at the path over the newer API save (the save
// becomes the conflict copy). The check puts the newer save back. A real edit
// in the box keeps today's conflict copy.

import { expect, test } from 'bun:test';
import { settleStaleConflict, type StaleConflictStore } from './stale-conflict';

const P = '/Artifacts/deck/index.html';
const COPY = '/Artifacts/deck/index (conflict 2026-12-09 1011).html';
const enc = (s: string) => new TextEncoder().encode(s);

/** A volume's head line, oldest first: each commit sets some paths. */
function fakeStore(line: Array<{ id: string; kind: string; set: Record<string, string | null> }>) {
  const state: Array<{ id: string; kind: string; files: Map<string, { version: string; text: string }> }> = [];
  let files = new Map<string, { version: string; text: string }>();
  for (const c of line) {
    files = new Map(files);
    for (const [path, text] of Object.entries(c.set)) {
      if (text === null) files.delete(path);
      else files.set(path, { version: c.id, text });
    }
    state.push({ id: c.id, kind: c.kind, files });
  }
  const writes: Array<{ path: string; text: string; ifMatch: string }> = [];
  const removed: string[] = [];
  const at = (id?: string) => (id ? state.find((s) => s.id === id)! : state[state.length - 1]!).files;
  const store: StaleConflictStore = {
    commits: async () => [...state].reverse().map(({ id, kind }) => ({ id, kind })),
    stat: async (path, id) => {
      const f = at(id).get(path);
      return f ? { version: f.version, size: enc(f.text).byteLength } : null;
    },
    read: async (path, id) => enc(at(id).get(path)!.text),
    write: async (path, bytes, ifMatch) => {
      writes.push({ path, text: new TextDecoder().decode(bytes), ifMatch });
    },
    remove: async (path) => {
      removed.push(path);
    },
  };
  return { store, writes, removed };
}

const seed = '<section data-slide>1</section>'.repeat(8);
const save1 = '<section data-slide>1</section>'.repeat(10);
const save2 = '<section data-slide>1</section>'.repeat(12);

test('a box that wakes with its unchanged old copy does not keep it over the newer API save', async () => {
  const { store, writes, removed } = fakeStore([
    { id: 'c1', kind: 'api', set: { [P]: seed } }, // created through the API; the box syncs it, then sleeps
    { id: 'c2', kind: 'api', set: { [P]: save1 } }, // editor saves while the box sleeps
    { id: 'c3', kind: 'api', set: { [P]: save2 } },
    { id: 'c4', kind: 'merge', set: { [P]: seed, [COPY]: save2 } }, // the wake merge
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBe('restored');
  // The newest save is current again, written only while the stale text is there; the copy goes.
  expect(writes).toEqual([{ path: P, text: save2, ifMatch: 'c4' }]);
  expect(removed).toEqual([COPY]);
});

test('a real edit in the box keeps the conflict copy, whichever side the merge kept', async () => {
  const boxEdit = '<section data-slide>box</section>';
  const wonByBox = fakeStore([
    { id: 'c1', kind: 'api', set: { [P]: seed } },
    { id: 'c2', kind: 'api', set: { [P]: save1 } },
    { id: 'c3', kind: 'merge', set: { [P]: boxEdit, [COPY]: save1 } },
  ]);
  expect(await settleStaleConflict(wonByBox.store, COPY, P)).toBeNull();
  expect(wonByBox.writes).toEqual([]);
  expect(wonByBox.removed).toEqual([]);

  const wonByApi = fakeStore([
    { id: 'c1', kind: 'api', set: { [P]: seed } },
    { id: 'c2', kind: 'api', set: { [P]: save1 } },
    { id: 'c3', kind: 'merge', set: { [COPY]: boxEdit } },
  ]);
  expect(await settleStaleConflict(wonByApi.store, COPY, P)).toBeNull();
  expect(wonByApi.removed).toEqual([]);
});

test('an old copy beside a text an API write put at the path stays for a person', async () => {
  const { store, writes, removed } = fakeStore([
    { id: 'c1', kind: 'api', set: { [P]: seed } },
    { id: 'c2', kind: 'api', set: { [P]: save1 } },
    { id: 'c3', kind: 'merge', set: { [COPY]: seed } },
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBeNull();
  expect(writes).toEqual([]);
  expect(removed).toEqual([]);
});

test('a copy with the same bytes as the path is left to the redundant-copy rule', async () => {
  const { store, removed } = fakeStore([
    { id: 'c1', kind: 'api', set: { [P]: seed } },
    { id: 'c2', kind: 'merge', set: { [COPY]: seed } },
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBeNull();
  expect(removed).toEqual([]);
});
