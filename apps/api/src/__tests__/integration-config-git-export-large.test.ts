/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): a diff too large to read path by path,
 * and a large branch folder, in the config git export (Config Volume Plan
 * P7.1).
 *
 * Platinum's diff names every new or removed folder as an entry of its own,
 * next to each file under it, in pages of 1,000; the diff reader follows 10
 * pages. Here each new file sits in its own chain of new folders, so a few
 * hundred files make a diff of thousands of entries.
 * - A diff that names more paths than one version may export
 *   (`CONFIG_EXPORT_MAX_FILES`): the version is read as one whole tree, one
 *   listing, never one read per diff entry.
 * - A diff of more entries than the diff reader follows (`diff_too_large`):
 *   the version is exported as one whole tree, within the caps, and the
 *   versions after it export from their changed paths in the same run.
 * - A new folder of the version inside a large branch folder: the export
 *   lists exactly the folder's path, never what the branch folder holds (a
 *   git call's output is capped at 10 MiB). The version exports, and the
 *   branch folder keeps every file.
 */
import { execFileSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

const { CONFIG_EXPORT_MAX_FILES, runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, at, fake, fileAt, install, log, out, remove, retireAll, root, setHead, statusOf, tipOf, trailerOf, v, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-large');
  install();
});
afterEach(() => {
  fake.diffPage = null;
});
afterAll(remove);

/** New folders per file below `skills/`: `skills/sNNN` and 39 more under it. */
const DEPTH = 40;
/**
 * `n` files, each in its own chain of {@link DEPTH} new folders. Every file
 * has the same bytes, so git stores one chain of trees for all of them:
 * 10,000 distinct trees take about 5 s to write on a Mac.
 */
const deep = (n: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`skills/s${String(i).padStart(3, '0')}/${Array.from({ length: DEPTH - 1 }, (_, d) => `d${d + 1}`).join('/')}/SKILL.md`, '# Skill\n']),
  );
/** The entries of Platinum's diff for {@link deep}`(n)` on a version without `skills/`: each file, its folders, and `skills`. */
const diffEntries = (n: number) => n * (DEPTH + 1) + 1;
/** The diff reader's reach: 10 pages of 1,000 changes. */
const DIFF_READER_ENTRIES = 10 * 1000;

const readsAt = (version: string, from: number, route: 'content' | 'list') =>
  fake.reads
    .slice(from)
    .filter((r) => r.route === route && r.at === version)
    .map((r) => r.path.replace(/^\//, ''));
/** The files of a commit in the remote, under `folder`. */
const filesUnder = (bare: string, commit: string, folder: string) => out(root, '--git-dir', bare, 'ls-tree', '-r', '--name-only', commit, '--', folder).split('\n').filter(Boolean);

describe('the config git export of large diffs and large branch folders', () => {
  test(`a diff of more than ${CONFIG_EXPORT_MAX_FILES} paths: the version is read as one whole tree, one listing, and no read of a path it holds no file at`, async () => {
    await retireAll();
    const w = await workspace([{}, BASE]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1) });

    const files = deep(125);
    expect(diffEntries(125)).toBeGreaterThan(CONFIG_EXPORT_MAX_FILES);
    expect(diffEntries(125)).toBeLessThanOrEqual(DIFF_READER_ENTRIES);
    const v2 = fake.land(w.volumeId, files);
    await setHead(w.projectId, v2);
    const seen = fake.reads.length;
    expect(await runConfigGitExportTick(at(1))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(readsAt(v2, seen, 'list')).toEqual(['']);
    const holds = new Set([...Object.keys(BASE), ...Object.keys(files)]);
    expect(readsAt(v2, seen, 'content').filter((path) => !holds.has(path))).toEqual([]);
    expect(filesUnder(w.bare, 'main', 'skills')).toEqual(Object.keys(files).sort());
  });

  test(`a diff of more than ${DIFF_READER_ENTRIES} entries (diff_too_large): the version exports as one whole tree, and the version after it from its changed paths, in the same run`, async () => {
    await retireAll();
    // Platinum's diff in pages of 1,000: the reader follows 10 pages.
    fake.diffPage = 1000;
    const w = await workspace([{}, BASE]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1) });

    const files = deep(250);
    expect(diffEntries(250)).toBeGreaterThan(DIFF_READER_ENTRIES);
    const v2 = fake.land(w.volumeId, files);
    const v3 = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(w.projectId, v3);
    const seen = fake.reads.length;
    expect(await runConfigGitExportTick(at(1))).toBe(2);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', attempts: 0, lastVersionId: v3, lastErrorCode: null });
    const [newest, whole] = log(w.bare, 'main', 3);
    expect(log(w.bare, 'main', 3).map((c) => trailerOf(c.body))).toEqual([v3, v2, v(1)]);
    expect(filesUnder(w.bare, whole!.sha, 'skills')).toEqual(Object.keys(files).sort());
    expect(fileAt(w.bare, newest!.sha, 'prompts/hello.md').toString()).toBe('Hello.\n');
    // v2 was listed whole; v3 was read from its changed paths, with no listing.
    expect(readsAt(v2, seen, 'list')).toEqual(['']);
    expect(readsAt(v3, seen, 'list')).toEqual([]);
  });

  test('a new folder of the version inside a large branch folder: the folder is looked up by its own path, the version exports, and the branch folder keeps every file', async () => {
    await retireAll();
    const w = await workspace([{}, BASE]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1) });

    // A person pushes data/big/ with 45,000 files of 200-byte paths: listing it whole prints about 11.4 MB, over the 10 MiB cap of one git call.
    // `data/` is no config folder, so the push is no config change. Built with git's plumbing: one blob, one tree.
    const blob = execFileSync('git', ['--git-dir', w.bare, 'hash-object', '-w', '--stdin'], { input: 'row\n' }).toString().trim();
    const name = (i: number) => `f${String(i).padStart(5, '0')}`.padEnd(200 - 'data/big/'.length, 'x');
    const big = Array.from({ length: 45_000 }, (_, i) => `100644 blob ${blob}\t${name(i)}\n`).join('');
    const mktree = (input: string) => execFileSync('git', ['--git-dir', w.bare, 'mktree'], { input }).toString().trim();
    const data = mktree(`040000 tree ${mktree(big)}\tbig\n`);
    const tip = tipOf(w.bare);
    const rootTree = mktree(`${out(root, '--git-dir', w.bare, 'ls-tree', tip)}\n040000 tree ${data}\tdata\n`);
    const pushed = out(root, '--git-dir', w.bare, 'commit-tree', rootTree, '-p', tip, '-m', 'a person adds a data folder');
    out(root, '--git-dir', w.bare, 'update-ref', 'refs/heads/main', pushed, tip);

    // The version adds a file there: Platinum's diff names the new folders data and data/big, and the file.
    const v2 = fake.land(w.volumeId, { 'data/big/prompt.md': 'Prompt.\n' });
    await setHead(w.projectId, v2);
    expect(await runConfigGitExportTick(at(1))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    // Against the person's push, the export added one file and changed nothing else.
    expect(out(root, '--git-dir', w.bare, 'diff-tree', '-r', '--name-status', pushed, 'main')).toBe('A\tdata/big/prompt.md');
    expect(fileAt(w.bare, 'main', 'data/big/prompt.md').toString()).toBe('Prompt.\n');
  });
});
