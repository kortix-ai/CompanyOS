/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the rule of the config git export
 * (Config Volume Plan P7.1). It never removes or replaces a branch path that
 * the volume never held.
 *
 * - A removed folder removes only the files under it that the volume held: a
 *   file a git push added there stays.
 * - A file of the version where the branch holds a folder: the write is left
 *   out (`path_skipped`; the log names how many, never which), and the
 *   folder's files stay.
 * - Any other change git would make to such a path (a folder of the version
 *   where the branch holds a file the volume never held): the check of the
 *   built tree fails the run (`git_failed`), and nothing is pushed.
 * - `manifest_path` never chooses a removal: its stem's `.yml` and `.toml`
 *   siblings in git stay on every export mode.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { logger } = await import('../lib/logger');
const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, MANIFEST, at, fake, fileAt, filesAt, install, log, rawPush, remove, retireAll, setHead, statusOf, tipOf, trailerOf, v, workspace } = await import(
  './helpers/config-git-export'
);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-rule');
  install();
});
afterAll(remove);

const IMPORT = { kind: 'system', id: null, label: 'Import' } as const;
/** The commit a push made with an export trailer the volume does not list: the next export has no anchor. */
const NO_ANCHOR = `Config version vc_${'Z'.repeat(26)}\n\nKortix-Config-Version: vc_${'Z'.repeat(26)}`;

describe('the config git export never removes or replaces a branch path the volume never held', () => {
  test('a removed folder removes only what the volume held: a file a git push added under it stays', async () => {
    await retireAll();
    const w = await workspace([{}, { 'kortix.yaml': MANIFEST, 'agents/x.md': 'X\n' }], { gitFiles: { 'kortix.yaml': MANIFEST, 'agents/ci.yml': 'on: push\n' } });
    // The import saved version 1: the path index names every file it saved.
    await recordVersionPaths(w.projectId, v(1), ['kortix.yaml', 'agents/x.md'], IMPORT, 'Import', at(-60));
    await runConfigGitExportTick(at(0));
    expect(filesAt(w.bare, 'main')).toEqual(['agents/ci.yml', 'agents/x.md', 'kortix.yaml']);

    const gone = fake.land(w.volumeId, {}, ['agents/x.md']);
    // Platinum's answer: the folder is gone, named once.
    fake.diffs.set(gone, [{ status: 'deleted', path: 'agents', type: 'dir' }]);
    await recordVersionPaths(w.projectId, gone, ['agents/x.md'], IMPORT, 'Remove the agents folder', at(-30));
    await setHead(w.projectId, gone);
    await runConfigGitExportTick(at(1));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: gone, lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(gone);
    expect(filesAt(w.bare, 'main')).toEqual(['agents/ci.yml', 'kortix.yaml']);
    expect(fileAt(w.bare, 'main', 'agents/ci.yml').toString()).toBe('on: push\n');
  });

  test("a file of the version where the branch holds a folder: the write is left out, the folder's 3 files stay, ok with path_skipped; the log names the count, never the path", async () => {
    await retireAll();
    const app = { 'apps/x/a.js': 'a\n', 'apps/x/b.js': 'b\n', 'apps/x/c.js': 'c\n' };
    const w = await workspace([{}, { ...BASE, 'apps/x': 'a file\n' }], { gitFiles: { ...BASE, ...app } });
    await recordVersionPaths(w.projectId, v(1), [...Object.keys(BASE), 'apps/x'], IMPORT, 'Import', at(-60));
    const lines: string[] = [];
    const spies = (['info', 'warn'] as const).map((level) => spyOn(logger, level).mockImplementation((message: unknown) => void lines.push(String(message))));
    try {
      await runConfigGitExportTick(at(0));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(filesAt(w.bare, 'main')).toEqual(['agents/writer.md', 'apps/x/a.js', 'apps/x/b.js', 'apps/x/c.js', 'kortix.yaml']);
    for (const [path, content] of Object.entries(app)) expect(fileAt(w.bare, 'main', path).toString()).toBe(content);
    const mine = lines.filter((line) => line.includes(w.projectId));
    expect(mine).toContain(`[config-git-export] project ${w.projectId}: 1 write(s) of this run would replace a folder of the branch; left out`);
    expect(mine.filter((line) => line.includes('apps/x'))).toEqual([]);
  });

  test('a folder of the version where the branch holds a file the volume never held: the check of the built tree fails the run (git_failed), nothing is pushed, the file stays', async () => {
    await retireAll();
    const w = await workspace([{}, { ...BASE, 'prompts/new/a.md': 'A\n' }], { gitFiles: { ...BASE, 'prompts/new': 'a file a person pushed\n' } });
    await recordVersionPaths(w.projectId, v(1), [...Object.keys(BASE), 'prompts/new/a.md'], IMPORT, 'Import', at(-60));
    const tip = tipOf(w.bare);
    await runConfigGitExportTick(at(0));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'git_failed', lastVersionId: null });
    expect(tipOf(w.bare)).toBe(tip);
    expect(fileAt(w.bare, 'main', 'prompts/new').toString()).toBe('a file a person pushed\n');
  });

  test("manifest_path never chooses a removal: its stem's .yml and .toml siblings, only in git, stay on every export mode", async () => {
    await retireAll();
    const siblings = { 'ci/deploy.yml': 'on: push\n', 'ci/deploy.toml': '[deploy]\nregion = "eu"\n' };
    const w = await workspace([{}, BASE], { manifestPath: 'ci/deploy.yaml', gitFiles: { ...BASE, ...siblings } });
    await recordVersionPaths(w.projectId, v(1), Object.keys(BASE), IMPORT, 'Import', at(-60));
    const keeps = (yml: string) => {
      expect(fileAt(w.bare, 'main', 'ci/deploy.yml').toString()).toBe(yml);
      expect(fileAt(w.bare, 'main', 'ci/deploy.toml').toString()).toBe(siblings['ci/deploy.toml']);
    };
    /** Export `version` at `minute`; answers whether the run listed it whole. */
    const exportAt = async (version: string, minute: number) => {
      await setHead(w.projectId, version);
      const seen = fake.reads.length;
      await runConfigGitExportTick(at(minute));
      expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(version);
      return fake.reads.slice(seen).some((r) => r.route === 'list' && r.at === version);
    };

    // The first export: one whole tree.
    expect(await exportAt(v(1), 0)).toBe(true);
    keeps('on: push\n');
    // A version exported from its changed paths.
    const edit = fake.land(w.volumeId, { 'agents/writer.md': 'You write well.\n' });
    expect(await exportAt(edit, 1)).toBe(false);
    keeps('on: push\n');
    // A push changed a manifest name of manifest_path (the branch's config drifted): the next version is a whole tree.
    rawPush(w.bare, { 'ci/deploy.yml': 'on: [push]\n' });
    const drift = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    expect(await exportAt(drift, 2)).toBe(true);
    keeps('on: [push]\n');
    // A trailer naming a version the volume does not list: the head alone, as one whole tree.
    rawPush(w.bare, {}, NO_ANCHOR, 'noreply@kortix.ai');
    const gap = fake.land(w.volumeId, { 'prompts/bye.md': 'Bye.\n' });
    expect(await exportAt(gap, 3)).toBe(true);
    keeps('on: [push]\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: gap, lastErrorCode: null });
  });
});
