/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`): what the config version routes read and hold (Config Volume Plan
 * P4.3), counted by the fake's reads.
 *
 * - Restore and revert decide from Platinum's diff between the two versions:
 *   a path it does not name is never read, however large the tree. Every
 *   path it names, every byte to write and every byte to compare is counted
 *   from the diff's sizes before any file read: past the bounds of one change,
 *   400 `config_change_too_large`, nothing saved. A path whose sizes differ is
 *   a write for certain: only its side to write is read. A folder change is no
 *   path to restore; a move is two; workspace content is left as it is. A
 *   given path the diff does not name is never read: equal at both (`noop`),
 *   or at neither (400 `config_path_not_found`), by the head's listing.
 * - A restore's message names how many paths it restores, never which.
 * - A restore guards its scope without reading a file: after `head_moved`,
 *   a config file another write adds or moves answers 409, and so does a mode
 *   change alone of a path it names; no file but the change's own is read.
 * - The detail lists at most `CONFIG_VERSION_FILES_MAX` files
 *   (`files_truncated`), and a detail in which a file hit a time bound of its
 *   diff is read again the next time (the clock is injected).
 * - The detail hashes at most `CONFIG_VERSION_HASH_MAX_BYTES` of files by
 *   their listed sizes, in byte order: a file past what is left, or with no
 *   listed size, has `sha256: null` and is never read.
 * - The diff reads at most `CONFIG_VERSION_DIFF_READ_MAX_BYTES` by the listed
 *   sizes of both sides, in byte order: a path past what is left, over
 *   `CONFIG_VERSION_DIFF_TEXT_MAX_BYTES` by itself, or with no listed size, is
 *   `too_large` and never read; a later path that fits is still read.
 * - A restore path that names no config file: 400 `config_path_invalid`.
 *
 * Big files share one buffer in the fake. Synthetic names only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { insertIntoView } = await import('./helpers/compat-views');
const { fakePlatinum, workspaceWithVolume, LISTED_MTIME } = await import('./helpers/fake-config-volume');
const { resetConfigVersionMemo } = await import('../projects/config-versions/service');
const { __setDetailDiffClockForTests } = await import('../projects/config-versions/detail-diff');
const {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_VERSION_DIFF_READ_MAX_BYTES,
  CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
  CONFIG_VERSION_FILES_MAX,
  CONFIG_VERSION_HASH_MAX_BYTES,
} = await import('@kortix/api-contract');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const MiB = 1024 * 1024;
/** The most 1 MiB files one change writes. */
const FIT = Math.floor(CONFIG_CHANGE_MAX_BYTES / MiB);
const A = new Uint8Array(MiB).fill(0x61);
/** The size of `A`, other bytes. */
const B = new Uint8Array(MiB).fill(0x62);
/** One byte longer than `A`: the listings alone show a difference. */
const B_LONGER = new Uint8Array(MiB + 1).fill(0x62);
const BASE = { 'kortix.yaml': 'agents:\n  editor:\n    prompt_file: agents/editor.md\n', 'agents/editor.md': 'You edit.\n' };
type Files = Record<string, string | Uint8Array>;
/** `n` files under `big/`, each holding `bytes`. */
const big = (n: number, bytes: Uint8Array): Files => Object.fromEntries(Array.from({ length: n }, (_, i) => [`big/${String(i).padStart(3, '0')}.md`, bytes]));

const fake = fakePlatinum();
const created: string[] = [];
let labels = 0;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-versions-cost');
  fake.install();
});

afterEach(() => {
  __setDetailDiffClockForTests();
  fake.beforeCommit = null;
});

afterAll(async () => {
  fake.uninstall();
  for (const projectId of created) {
    await db.execute(sql`delete from kortix.account_tokens where project_id = ${projectId}`);
    await db.delete(projects).where(eq(projects.projectId, projectId));
  }
});

/** A workspace served from its config volume (`versions`, the last is the head) and its owner's key. */
async function workspace(versions: Record<string, Files>) {
  const label = `cfgv-cost-${++labels}-${crypto.randomUUID().slice(0, 6)}`;
  const { projectId, cv } = await workspaceWithVolume(fake, label, versions);
  created.push(projectId);
  await db.update(projects).set({ manifestPath: 'kortix.yaml', metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, projectId));
  const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
  const accountId = row!.accountId;
  const owner = crypto.randomUUID();
  await insertIntoView(db, accountMembers, [{ userId: owner, accountId, accountRole: 'owner', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId, userId: owner, projectRole: 'manager' }]);
  const secret = (await createAccountToken({ accountId, userId: owner, projectId, name: 'cfgv-cost', agentGrant: null as any })).secretKey;
  clearAuthorizeCaches();
  resetConfigVersionMemo();
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const res = await app.request(`/v1/projects/${projectId}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, text, body: (text ? JSON.parse(text) : null) as any };
  };
  const volumeId = cv.volume.name;
  const head = () => [...fake.volumes.get(volumeId)!.keys()].at(-1)!;
  const fileAtHead = (path: string) => {
    const bytes = fake.volumes.get(volumeId)!.get(head())!.get(path);
    return bytes === undefined ? null : typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
  };
  let reads = fake.reads.length;
  let writes = fake.writes.length;
  /** Count from here on. */
  const mark = () => {
    reads = fake.reads.length;
    writes = fake.writes.length;
  };
  /**
   * File reads of this workspace's versions since `mark()` (every path, or the
   * ones `match` names), with the version each named. A read of another
   * volume's version is not counted: an earlier test's save publishes a config
   * release in the background, which reads every file at its new version.
   */
  const fileReads = (match: (path: string) => boolean = () => true) => {
    const ours = new Set(fake.volumes.get(volumeId)!.keys());
    return fake.reads.slice(reads).filter((r) => r.route === 'content' && r.at !== null && ours.has(r.at) && match(r.path));
  };
  const plans = () => fake.writes.slice(writes).filter((w) => w.op === 'plan');
  return { volumeId, call, head, fileAtHead, mark, fileReads, plans };
}

const underBig = (path: string) => path.startsWith('/big/');

describe('restore: what it reads and holds', () => {
  test('every path, 30 equal files of 1 MiB and 2 that differ: 200; a path Platinum\'s diff does not name is never read, a file whose sizes differ is read on the version side only, one at equal sizes on both', async () => {
    const w = await workspace({
      [V(1)]: { ...BASE, ...big(30, A), 'docs/guide.md': 'Old guide.\n', 'docs/sized.md': 'short\n' },
      [V(2)]: { ...BASE, ...big(30, A), 'docs/guide.md': 'New guide.\n', 'docs/sized.md': 'a longer text\n' },
    });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'applied', noop: false, version: { message: `Restore all to ${V(1)}` } });
    expect(w.fileAtHead('docs/guide.md')).toBe('Old guide.\n');
    expect(w.fileAtHead('docs/sized.md')).toBe('short\n');
    expect(w.plans().map((p) => p.files)).toEqual([['docs/guide.md', 'docs/sized.md']]);
    // The diff names docs/guide.md and docs/sized.md only: no file under big/ is read.
    expect(w.fileReads(underBig)).toEqual([]);
    // docs/guide.md has equal sizes: the restore reads both sides. docs/sized.md's sizes differ: the restore reads the
    // version's side only. The write path then reads each written file at the head once, for its own checks.
    const readsOf = (path: string) => w.fileReads((p) => p === path).map((read) => read.at).sort();
    expect(readsOf('/docs/guide.md')).toEqual([V(1), V(2), V(2)]);
    expect(readsOf('/docs/sized.md')).toEqual([V(1), V(2)]);
  });

  test(`every path, ${FIT + 15} files of 1 MiB whose bytes differ at equal sizes: 400 config_change_too_large before any file read, as comparing them passes the byte bound; nothing saved`, async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(FIT + 15, A) }, [V(2)]: { ...BASE, ...big(FIT + 15, B) } });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(w.head()).toBe(V(2));
    expect(w.plans()).toEqual([]);
    expect(w.fileReads()).toEqual([]);
  });

  test('every path, 30 files of 1 MiB another version rewrote with the same bytes: 400 config_change_too_large before any file read, as comparing them passes the byte bound; nothing saved', async () => {
    // Platinum names a path whose entry changed, here its mode: the bytes are equal, and only a compare of both sides shows it.
    const w = await workspace({ [V(1)]: { ...BASE, ...big(30, A) }, [V(2)]: { ...BASE, ...big(30, A) } });
    fake.modesAt.set(w.head(), new Map(Object.keys(big(30, A)).map((path) => [path, 0o755])));
    try {
      w.mark();
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
      expect(w.fileReads()).toEqual([]);
      expect(w.plans()).toEqual([]);
      expect(w.head()).toBe(V(2));
    } finally {
      fake.modesAt.delete(w.head());
    }
  });

  test(`every path, ${CONFIG_CHANGE_MAX_PATHS + 1} files changed at equal sizes: 400 config_change_too_large before any file read; nothing saved`, async () => {
    const files = (text: string) => Object.fromEntries(Array.from({ length: CONFIG_CHANGE_MAX_PATHS + 1 }, (_, i) => [`many/${String(i).padStart(3, '0')}.md`, text]));
    const w = await workspace({ [V(1)]: { ...BASE, ...files('A\n') }, [V(2)]: { ...BASE, ...files('B\n') } });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_change_too_large' });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });

  test('every path, 30 files of 1 MiB whose sizes differ: 400 config_change_too_large before any file read; nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(30, A) }, [V(2)]: { ...BASE, ...big(30, B_LONGER) } });
    w.mark();
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'config_change_too_large' });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });

  test('the message names how many paths it restores and the version, never a path', async () => {
    const w = await workspace({
      [V(1)]: { ...BASE, 'docs/a.md': 'A1\n', 'docs/b.md': 'B1\n', 'docs/c.md': 'C1\n' },
      [V(2)]: { ...BASE, 'docs/a.md': 'A2\n', 'docs/b.md': 'B2\n', 'docs/c.md': 'C2\n' },
    });
    const two = await w.call('POST', '/config/restore', { version: V(1), paths: ['docs/a.md', 'docs/b.md'] });
    expect(two.status).toBe(200);
    expect(two.body.version.message).toBe(`Restore 2 paths to ${V(1)}`);
    const one = await w.call('POST', '/config/restore', { version: V(1), paths: ['docs/c.md'], message: 'Back to the first draft.' });
    expect(one.status).toBe(200);
    expect(one.body.version.message).toBe(`Restore 1 path to ${V(1)}\n\nBack to the first draft.`);
    const list = await w.call('GET', '/config/versions?limit=2');
    expect(list.body.versions.map((v: { message: string }) => v.message.split('\n')[0])).toEqual([`Restore 1 path to ${V(1)}`, `Restore 2 paths to ${V(1)}`]);
    for (const text of [two.text, one.text]) expect(text).not.toContain('docs/');
  });

  test('a path that names no config file: 400 config_path_invalid naming each; nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });
    w.mark();
    const bad = ['../escape.md', 'memory/notes.md', 'apps/site/index.html'];
    const r = await w.call('POST', '/config/restore', { version: V(1), paths: [...bad, 'docs/a.md'] });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_invalid', paths: bad });
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });
});

describe('restore: the paths it guards', () => {
  const versions = () => ({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n' } });

  test('every path: a config file another write adds between the read and the save: 409 config_conflict naming it; after head_moved no file but the change\'s own is read; nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(10, A), 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, ...big(10, A), 'docs/a.md': 'A2\n' } });
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, { 'prompts/added.md': 'Added by another write.\n' });
      // The retry after head_moved is counted from here.
      w.mark();
    };
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['prompts/added.md'] });
    // The change's own path, read at the new head for its own check; no file the restore found equal.
    expect(w.fileReads().map((read) => [read.path, read.at])).toEqual([['/docs/a.md', other]]);
    expect(w.head()).toBe(other!);
    expect(w.fileAtHead('docs/a.md')).toBe('A2\n');
  });

  test('a given path whose mode alone another write changes: 409 config_conflict naming it; after head_moved no file but the change\'s own is read; nothing saved', async () => {
    const w = await workspace(versions());
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, { 'kortix.yaml': BASE['kortix.yaml'] }, [], { 'kortix.yaml': 0o755 });
      w.mark();
    };
    // kortix.yaml is equal at V1 and V2: the restore writes docs/a.md and guards kortix.yaml.
    const r = await w.call('POST', '/config/restore', { version: V(1), paths: ['docs/a.md', 'kortix.yaml'] });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['kortix.yaml'] });
    expect(w.fileReads().map((read) => [read.path, read.at])).toEqual([['/docs/a.md', other]]);
    expect(w.head()).toBe(other!);
    expect(w.fileAtHead('docs/a.md')).toBe('A2\n');
  });
});

describe('restore: the paths its diff does not name', () => {
  test('a given path both versions hold equal is read nowhere (200 noop); a given path neither holds: 400 config_path_not_found naming it', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(3, A) }, [V(2)]: { ...BASE, ...big(3, A), 'docs/b.md': 'B\n' } });
    w.mark();
    const same = await w.call('POST', '/config/restore', { version: V(1), paths: ['big/000.md'] });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ status: 'applied', noop: true, version: { id: V(2) } });
    expect(w.fileReads()).toEqual([]);
    const missing = await w.call('POST', '/config/restore', { version: V(1), paths: ['big/000.md', 'docs/none.md'] });
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ status: 'refused', http_status: 400, code: 'config_path_not_found', paths: ['docs/none.md'] });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
  });

  test('every path: workspace content the diff names is left as it is; the config file is restored', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2, longer\n', 'memory/note.md': 'A note.\n' } });
    const r = await w.call('POST', '/config/restore', { version: V(1) });
    expect(r.status).toBe(200);
    expect(w.plans().map((p) => [p.files, p.removes])).toEqual([[['docs/a.md'], []]]);
    expect(w.fileAtHead('docs/a.md')).toBe('A1\n');
    expect(w.fileAtHead('memory/note.md')).toBe('A note.\n');
  });
});

describe('restore: what Platinum\'s diff names', () => {
  test('a folder change is no path to restore: the restore saves the file the diff names only', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2, longer\n' } });
    const folder = { type: 'dir', size: 0, mode: 0o755, mtime: LISTED_MTIME };
    fake.diffAlso.push({ status: 'added', path: '/docs/sub', old_path: null, type: 'dir', before: null, after: folder });
    try {
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect(r.status).toBe(200);
      expect(w.plans().map((p) => [p.files, p.removes])).toEqual([[['docs/a.md'], []]]);
      expect(w.fileAtHead('docs/a.md')).toBe('A1\n');
    } finally {
      fake.diffAlso.length = 0;
    }
  });

  test('a move the diff names as one rename: the restore writes the old path back and removes the new one', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'prompts/old.md': 'Moved.\n' }, [V(2)]: { ...BASE, 'prompts/new.md': 'Moved.\n' } });
    fake.pairsRenames = true;
    try {
      const r = await w.call('POST', '/config/restore', { version: V(1) });
      expect(r.status).toBe(200);
      expect(w.plans().map((p) => [p.files, p.removes])).toEqual([[['prompts/old.md'], ['prompts/new.md']]]);
      expect(w.fileAtHead('prompts/old.md')).toBe('Moved.\n');
      expect(w.fileAtHead('prompts/new.md')).toBeNull();
    } finally {
      fake.pairsRenames = false;
    }
  });
});

describe('revert: what it reads and holds', () => {
  test('a version that removed 30 files of 1 MiB: 400 config_change_too_large before any file read; nothing saved', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(30, A) }, [V(2)]: { ...BASE } });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'config_change_too_large' });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });

  test('the head version, which changed 30 files of 1 MiB whose parent sizes differ: 400 config_change_too_large before any file read', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(30, B_LONGER) }, [V(2)]: { ...BASE, ...big(30, A) } });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'config_change_too_large' });
    expect(w.fileReads()).toEqual([]);
    expect(w.head()).toBe(V(2));
  });

  test(`a version under the head that changed ${FIT + 15} files of 1 MiB at equal sizes: 400 config_change_too_large before any file read, as the parent's bytes to write pass the bound; nothing saved`, async () => {
    const n = FIT + 15;
    const w = await workspace({
      [V(1)]: { ...BASE, ...big(n, B) },
      [V(2)]: { ...BASE, ...big(n, A) },
      [V(3)]: { ...BASE, ...big(n, A), 'docs/other.md': 'Another change.\n' },
    });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'config_change_too_large' });
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(3));
    // The diff between the version and the head names docs/other.md only: the head still holds what the version wrote.
    expect(w.fileReads()).toEqual([]);
  });

  test('a version within the bounds reverts as before: 200, the head equals the parent for every path it changed', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, ...big(3, B_LONGER), 'docs/a.md': 'A1\n' }, [V(2)]: { ...BASE, ...big(3, A), 'docs/a.md': 'A2\n', 'docs/new.md': 'New.\n' } });
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'applied', noop: false, version: { message: `Revert ${V(2)}` } });
    expect(w.fileAtHead('docs/a.md')).toBe('A1\n');
    expect(w.fileAtHead('docs/new.md')).toBeNull();
    expect(w.fileAtHead('big/000.md')).toHaveLength(MiB + 1);
  });
});

describe('revert: a path the head changed since', () => {
  test('a later version wrote it at another size: 409 config_conflict naming it, no file read (the sizes tell); nothing saved, the head unchanged', async () => {
    const w = await workspace({
      [V(1)]: { ...BASE, 'a.md': 'zero\n' },
      [V(2)]: { ...BASE, 'a.md': 'one\n' },
      [V(3)]: { ...BASE, 'a.md': 'a longer text than one\n' },
    });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['a.md'] });
    expect(w.fileReads()).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(3));
    expect(w.fileAtHead('a.md')).toBe('a longer text than one\n');
  });

  test('a later version rewrote it at the same size with other bytes: 409 config_conflict naming it; a path the diff does not name is never read; nothing saved', async () => {
    const w = await workspace({
      [V(1)]: { ...BASE, 'a.md': 'zero\n', 'b.md': 'one\n' },
      [V(2)]: { ...BASE, 'a.md': 'ZERO\n', 'b.md': 'ONE\n' },
      [V(3)]: { ...BASE, 'a.md': 'Zero\n', 'b.md': 'ONE\n' },
    });
    w.mark();
    const r = await w.call('POST', `/config/versions/${V(2)}/revert`, {});
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['a.md'] });
    // a.md: equal sizes at the version and the head, so both sides are compared. b.md: the head holds what V(2) wrote, by the diff.
    expect(w.fileReads((path) => path === '/a.md').map((read) => read.at).sort()).toEqual([V(2), V(3)]);
    expect(w.fileReads((path) => path === '/b.md')).toEqual([]);
    expect(w.plans()).toEqual([]);
    expect(w.head()).toBe(V(3));
  });
});

describe('detail: what it keeps', () => {
  test(`a version of ${CONFIG_VERSION_FILES_MAX + 3} files lists the first ${CONFIG_VERSION_FILES_MAX} in byte order, with files_truncated`, async () => {
    const many = Object.fromEntries(Array.from({ length: CONFIG_VERSION_FILES_MAX }, (_, i) => [`many/${String(i).padStart(4, '0')}.md`, `File ${i}.\n`]));
    const w = await workspace({ [V(1)]: { ...BASE, ...many }, [V(2)]: { ...BASE, ...many, 'zz/last.md': 'Last.\n' } });
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    expect(r.body.files).toHaveLength(CONFIG_VERSION_FILES_MAX);
    expect(r.body.files_truncated).toBe(true);
    expect(r.body.files[0].path).toBe('agents/editor.md');
    expect(r.body.files.at(-1).path).toBe(`many/${String(CONFIG_VERSION_FILES_MAX - 3).padStart(4, '0')}.md`);
    expect(r.body.diff.map((d: { path: string }) => d.path)).toEqual(['zz/last.md']);
  });

  test(`one detail hashes at most ${CONFIG_VERSION_HASH_MAX_BYTES} bytes of files, in byte order: a file past what is left, or with no listed size, has sha256 null and is never read; a later file that fits is hashed`, async () => {
    const note = 'A note.\n';
    // In byte order: agents/editor.md, docs/note.md, docs/unsized.md, then 1 MiB files under hash/ until one does not fit, 7 more past it, then kortix.yaml.
    const fit = Math.floor((CONFIG_VERSION_HASH_MAX_BYTES - Buffer.byteLength(BASE['agents/editor.md']) - Buffer.byteLength(note)) / MiB);
    const names = Array.from({ length: fit + 7 }, (_, i) => `hash/${String(i).padStart(3, '0')}.md`);
    const tree: Files = { ...BASE, ...Object.fromEntries(names.map((path) => [path, A])), 'docs/unsized.md': 'No listed size.\n' };
    // Only docs/note.md changes: the diff reads no other file.
    const w = await workspace({ [V(1)]: tree, [V(2)]: { ...tree, 'docs/note.md': note } });
    const past = names.slice(fit);
    fake.unsized.add('docs/unsized.md');
    fake.modes.set(past[1]!, 0o755);
    try {
      w.mark();
      const r = await w.call('GET', `/config/versions/${V(2)}`);
      expect(r.status).toBe(200);
      const files = r.body.files as Array<{ path: string; sha256: string | null; size: number | null; mode: number | null }>;
      const byPath = new Map(files.map((f) => [f.path, f]));
      expect(files.filter((f) => f.sha256 === null).map((f) => f.path)).toEqual(['docs/unsized.md', ...past]);
      expect(byPath.get('docs/unsized.md')).toEqual({ path: 'docs/unsized.md', sha256: null, size: null, mode: null });
      // A file past the budget keeps its listed size and mode.
      expect(byPath.get(past[0]!)).toEqual({ path: past[0], sha256: null, size: MiB, mode: null });
      expect(byPath.get(past[1]!)).toEqual({ path: past[1], sha256: null, size: MiB, mode: 0o755 });
      const hex = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');
      expect(byPath.get('kortix.yaml')!.sha256).toBe(hex(BASE['kortix.yaml']));
      expect(byPath.get('docs/note.md')!.sha256).toBe(hex(note));
      expect(byPath.get(names[fit - 1]!)!.sha256).toMatch(/^[0-9a-f]{64}$/);
      const hashed = files.filter((f) => f.sha256 !== null);
      expect(hashed.reduce((n, f) => n + f.size!, 0)).toBeLessThanOrEqual(CONFIG_VERSION_HASH_MAX_BYTES);
      const unread = new Set(['/docs/unsized.md', ...past.map((path) => `/${path}`)]);
      expect(w.fileReads((path) => unread.has(path))).toEqual([]);
      expect(w.fileReads((path) => path.startsWith('/hash/'))).toHaveLength(fit);
    } finally {
      fake.unsized.delete('docs/unsized.md');
      fake.modes.delete(past[1]!);
    }
  });

  test('a detail in which a file hit the time budget of its diff is read again next time; one that did not is kept', async () => {
    const w = await workspace({ [V(1)]: { ...BASE, 'docs/a.md': 'A1\n', 'docs/b.md': 'B1\n' }, [V(2)]: { ...BASE, 'docs/a.md': 'A2\n', 'docs/b.md': 'B2\n' } });
    // Every diff of a file takes 1 s by this clock: the first file spends the budget, the second finds none left.
    let t = 0;
    __setDetailDiffClockForTests(() => (t += 1_000));
    w.mark();
    const first = await w.call('GET', `/config/versions/${V(2)}`);
    expect(first.status).toBe(200);
    expect(first.body.diff.map((d: { path: string; patch_omitted: string | null }) => [d.path, d.patch_omitted])).toEqual([
      ['docs/a.md', null],
      ['docs/b.md', 'too_large'],
    ]);
    const perDetail = w.fileReads().length;
    expect(perDetail).toBeGreaterThan(0);
    w.mark();
    await w.call('GET', `/config/versions/${V(2)}`);
    expect(w.fileReads()).toHaveLength(perDetail);
    __setDetailDiffClockForTests();
    w.mark();
    const whole = await w.call('GET', `/config/versions/${V(2)}`);
    expect(whole.body.diff.map((d: { patch_omitted: string | null }) => d.patch_omitted)).toEqual([null, null]);
    expect(w.fileReads()).toHaveLength(perDetail);
    w.mark();
    expect((await w.call('GET', `/config/versions/${V(2)}`)).body).toEqual(whole.body);
    expect(w.fileReads()).toEqual([]);
  });
});

describe('detail: what its diff reads', () => {
  test(`the diff reads at most ${CONFIG_VERSION_DIFF_READ_MAX_BYTES} bytes by listed sizes, in byte order: a path past what is left is too_large and never read; a later path that fits is read and has its patch`, async () => {
    // Zero bytes: under the bound of one path, and binary, so a file the diff reads spends no patch or time budget.
    const zeros = new Uint8Array(1_000_000);
    const fit = Math.floor(CONFIG_VERSION_DIFF_READ_MAX_BYTES / zeros.byteLength);
    const added = Array.from({ length: fit + 3 }, (_, i) => `add/${String(i).padStart(3, '0')}.md`);
    // In byte order the diff meets every add/ file, then zz/small.md.
    const w = await workspace({ [V(1)]: BASE, [V(2)]: { ...BASE, ...Object.fromEntries(added.map((path) => [path, zeros])), 'zz/small.md': 'Small.\n' } });
    w.mark();
    const r = await w.call('GET', `/config/versions/${V(2)}`);
    expect(r.status).toBe(200);
    // The hash reads each file it hashes once (its sha256 is set); every other read of a path is the diff's.
    const hashed = new Set((r.body.files as Array<{ path: string; sha256: string | null }>).filter((f) => f.sha256 !== null).map((f) => f.path));
    const diffReads = (path: string) => w.fileReads((p) => p === `/${path}`).length - (hashed.has(path) ? 1 : 0);
    expect(added.map(diffReads)).toEqual(added.map((_, i) => (i < fit ? 1 : 0)));
    expect(diffReads('zz/small.md')).toBe(1);
    expect(r.body.diff).toEqual([
      ...added.map((path, i) => ({ path, status: 'added', patch: null, patch_omitted: i < fit ? 'binary' : 'too_large' })),
      { path: 'zz/small.md', status: 'added', patch: expect.stringContaining('+Small.'), patch_omitted: null },
    ]);
  });

  test(`a path whose two listed sizes pass ${CONFIG_VERSION_DIFF_TEXT_MAX_BYTES} bytes together, or that a listing names no size for, is too_large with its status from the listings, and the diff never reads it`, async () => {
    // 600,000 bytes on each side: each side under the bound, both together over it.
    const w = await workspace({
      [V(1)]: { ...BASE, 'docs/big.md': new Uint8Array(600_000).fill(0x78), 'docs/gone.md': B_LONGER },
      [V(2)]: { ...BASE, 'docs/big.md': new Uint8Array(600_000).fill(0x79), 'docs/unsized.md': 'No listed size.\n' },
    });
    fake.unsized.add('docs/unsized.md');
    try {
      w.mark();
      const r = await w.call('GET', `/config/versions/${V(2)}`);
      expect(r.status).toBe(200);
      // One read under docs/: the hash's, of docs/big.md at the version (its sha256 is set).
      expect(w.fileReads((path) => path.startsWith('/docs/'))).toEqual([{ route: 'content', path: '/docs/big.md', at: V(2) }]);
      expect(r.body.files.find((f: { path: string }) => f.path === 'docs/big.md').sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(r.body.diff).toEqual([
        { path: 'docs/big.md', status: 'changed', patch: null, patch_omitted: 'too_large' },
        { path: 'docs/gone.md', status: 'removed', patch: null, patch_omitted: 'too_large' },
        { path: 'docs/unsized.md', status: 'added', patch: null, patch_omitted: 'too_large' },
      ]);
    } finally {
      fake.unsized.delete('docs/unsized.md');
    }
  });
});
