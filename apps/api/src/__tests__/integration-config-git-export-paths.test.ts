/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): which paths a commit of the config git
 * export (Config Volume Plan P7.1) writes and removes.
 *
 * - A file that became a folder, and a folder that became a file: exported
 *   in one tick, on the changed-path export and on the whole-tree export.
 * - A path git does not keep (`.git/…`): the run fails `path_invalid`,
 *   nothing is pushed.
 * - A folder the diff names as removed: every file under it goes.
 * - Versions exported from their changed paths never read the path index.
 *
 * Which paths the export may remove at all, and drift:
 * `integration-config-git-export-scope.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const pathIndex = await import('../projects/config-volume/paths');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, GIT_FILES, THREE, at, fake, fileAt, filesAt, install, log, remove, setHead, statusOf, tipOf, trailerOf, v, workspace } = await import(
  './helpers/config-git-export'
);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-paths');
  install();
});
afterAll(remove);


describe('the config git export paths', () => {
  test('a file that becomes a folder, and back: each exported in one tick on the changed-path export', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/foo': 'one file\n' }]);
    await runConfigGitExportTick(at(0));
    expect(fileAt(w.bare, 'main', 'skills/foo').toString()).toBe('one file\n');

    const folder = fake.land(w.volumeId, { 'skills/foo/SKILL.md': '# Foo\n' }, ['skills/foo']);
    await setHead(w.projectId, folder);
    await runConfigGitExportTick(at(1));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(folder);
    expect(filesAt(w.bare, 'main').filter((p) => p.startsWith('skills/'))).toEqual(['skills/foo/SKILL.md']);

    const file = fake.land(w.volumeId, { 'skills/foo': 'a file again\n' }, ['skills/foo/SKILL.md']);
    await setHead(w.projectId, file);
    await runConfigGitExportTick(at(2));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(file);
    expect(filesAt(w.bare, 'main').filter((p) => p.startsWith('skills/'))).toEqual(['skills/foo']);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: file });
  });

  test('a file that is a folder in the version, and a folder that is a file: one tick on the whole-tree export', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/foo/SKILL.md': '# Foo\n', 'skills/bar': 'bar file\n' }], {
      gitFiles: { ...GIT_FILES, 'skills/foo': 'foo file\n', 'skills/bar/SKILL.md': '# Bar\n' },
    });
    await runConfigGitExportTick(at(0));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(filesAt(w.bare, 'main').filter((p) => p.startsWith('skills/'))).toEqual(['skills/bar', 'skills/foo/SKILL.md']);
  });

  test('a version that holds a path git does not keep: path_invalid, nothing pushed', async () => {
    const w = await workspace([{}, { ...BASE, '.git/config': '[core]\n' }]);
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(at(0));
    expect(tipOf(w.bare)).toBe(seed);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'path_invalid', nextAttemptAt: at(1).toISOString() });
  });

  test('the diff names a removed folder once: every file under it goes from the branch', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/dir/a.md': 'A\n', 'skills/dir/sub/b.md': 'B\n' }]);
    await runConfigGitExportTick(at(0));
    expect(filesAt(w.bare, 'main').filter((p) => p.startsWith('skills/'))).toEqual(['skills/dir/a.md', 'skills/dir/sub/b.md']);

    const gone = fake.land(w.volumeId, {}, ['skills/dir/a.md', 'skills/dir/sub/b.md']);
    fake.diffs.set(gone, [{ status: 'deleted', path: 'skills/dir' }]);
    await setHead(w.projectId, gone);
    await runConfigGitExportTick(at(1));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(gone);
    expect(filesAt(w.bare, 'main').filter((p) => p.startsWith('skills/'))).toEqual([]);
  });

  test('versions exported from their changed paths never read the path index', async () => {
    const w = await workspace(THREE);
    await runConfigGitExportTick(at(0));
    const a = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' });
    const b = fake.land(w.volumeId, { 'prompts/b.md': 'B.\n' });
    await setHead(w.projectId, b);
    const spy = spyOn(pathIndex, 'indexedPaths');
    try {
      await runConfigGitExportTick(at(1));
      expect(log(w.bare, 'main', 2).map((c) => trailerOf(c.body))).toEqual([b, a]);
      expect(spy).toHaveBeenCalledTimes(0);
    } finally {
      spy.mockRestore();
    }
  });
});
