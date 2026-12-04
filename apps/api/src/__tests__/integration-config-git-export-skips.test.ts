/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): paths git cannot keep and the config
 * git export (Config Volume Plan P7.1).
 *
 * - A version that holds paths git cannot keep (`..`, `.git`, and the names
 *   git refuses as `.git` on NTFS and HFS+): the export leaves them out
 *   without reading them, exports every other file, and is `ok` with
 *   `path_skipped`. Names that only look alike (`.gitkeep`, `git~10.md`)
 *   are exported.
 * - The next version exports; its removal of such a path is left out too; a
 *   later run that leaves nothing out clears the code.
 * - A write git did not keep although every path passed (a file and a file
 *   under it, which no file system holds at once): the check of the built
 *   tree counts it, `ok` with `path_skipped`.
 * - A path the version holds that git cannot keep is never removed: a
 *   parent that holds it (git on Linux keeps HFS+ aliases of `.git`) keeps
 *   its copy, also when the path index names it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, GIT_FILES, at, fake, fileAt, filesAt, install, log, remove, setHead, statusOf, trailerOf, v, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-skips');
  install();
});
afterAll(remove);

/** Paths git refuses (`verify_path` with NTFS and HFS protection), at the top and as deeper segments. */
const UNKEEPABLE = [
  '.git/config',
  'skills/a/.git./config',
  'skills/b/.git /config',
  'skills/c/git~1/config',
  'skills/d/GIT~1/config',
  'skills/e/.git::$INDEX_ALLOCATION/config',
  'skills/f/x\\.git/config',
  'skills/g/.g\u200cit/config',
  'skills/h/.gi\ufefft/config',
  'skills/i/../config',
  '../outside.md',
];
/** Names that only look like those: git keeps them. */
const KEPT = { 'skills/k/.gitkeep': '', 'skills/k/git~10.md': 'ten\n', 'skills/k/.github.md': 'hub\n' };

/** The paths the export read from the volume (file content or stat). */
const readPaths = () => new Set(fake.reads.filter((r) => r.route === 'content' || r.route === 'stat').map((r) => r.path.replace(/^\//, '')));

describe('the config git export and paths git cannot keep', () => {
  test('a version with paths git cannot keep: never read, left out; every other file is exported; ok with path_skipped', async () => {
    const w = await workspace([{}, { ...BASE, ...KEPT, ...Object.fromEntries(UNKEEPABLE.map((path) => [path, 'not kept\n'])) }]);
    await runConfigGitExportTick(at(0));

    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(filesAt(w.bare, 'main')).toEqual([...Object.keys(GIT_FILES), 'README.md', ...Object.keys(KEPT)].sort());
    expect(UNKEEPABLE.filter((path) => readPaths().has(path))).toEqual([]);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), attempts: 0, lastErrorCode: 'path_skipped' });
  });

  test('the next version exports, its removal of such a path is left out too; a later run that leaves nothing out clears the code', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/notes/SKILL.md': '# Notes\n', 'skills/x/.git/config': '[core]\n' }]);
    await runConfigGitExportTick(at(0));
    expect(filesAt(w.bare, 'main')).toContain('skills/notes/SKILL.md');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastErrorCode: 'path_skipped' });

    // The next version drops the path git cannot keep (Platinum's diff names it, and its folders) and adds a prompt.
    const v2 = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' }, ['skills/x/.git/config']);
    await setHead(w.projectId, v2);
    await runConfigGitExportTick(at(1));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(filesAt(w.bare, 'main')).toContain('prompts/a.md');
    expect(readPaths().has('skills/x/.git/config')).toBe(false);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: 'path_skipped' });

    const v3 = fake.land(w.volumeId, { 'prompts/b.md': 'B.\n' });
    await setHead(w.projectId, v3);
    await runConfigGitExportTick(at(2));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v3);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v3, lastErrorCode: null });
  });

  test('a write git did not keep although its path passed: the check of the built tree counts it, ok with path_skipped', async () => {
    // No file system holds a file and a file under it at once; git keeps the second record and drops the first.
    const w = await workspace([{}, { ...BASE, 'skills/foo': 'a file\n', 'skills/foo/SKILL.md': '# Foo\n' }]);
    await runConfigGitExportTick(at(0));

    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(filesAt(w.bare, 'main').filter((path) => path.startsWith('skills/'))).toEqual(['skills/foo/SKILL.md']);
    expect(readPaths().has('skills/foo')).toBe(true);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });
  });

  test("a path the version holds that git cannot keep is never removed: the parent's copy stays, also when the path index names it", async () => {
    // Git on Linux has HFS+ protection off, so a branch can hold an HFS+ alias of `.git`: every git process of this test runs so.
    const linuxGit = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.protectHFS', GIT_CONFIG_VALUE_0: 'false' };
    Object.assign(process.env, linuxGit);
    try {
      const alias = 'skills/h/.g\u200cit/config';
      const w = await workspace([{}, { ...BASE, [alias]: 'volume copy\n' }], { gitFiles: { ...GIT_FILES, [alias]: 'git copy\n' } });
      await recordVersionPaths(w.projectId, v(1), [...Object.keys(BASE), alias], { kind: 'system', id: null, label: 'Import' }, 'Import', at(-30));
      await runConfigGitExportTick(at(0));

      expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
      expect(fileAt(w.bare, 'main', alias).toString()).toBe('git copy\n');
      expect(readPaths().has(alias)).toBe(false);
      expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });
    } finally {
      for (const key of Object.keys(linuxGit)) delete process.env[key];
    }
  });
});
