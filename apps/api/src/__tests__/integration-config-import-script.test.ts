/**
 * Integration test (the batch script as a real process, real Postgres, local
 * git repositories): `src/scripts/config-volume-import.ts` of Config Volume
 * Plan P3.2.
 *
 * - `--dry-run --out <file>` over two workspaces: one would import, one is
 *   refused. Standard output names ids, states, codes and counts only (no
 *   file path, no repository URL); the result file holds one record each,
 *   the refusal with its paths; no volume is created; exit code 1.
 * - A second run with the same result file skips the workspace that is done.
 * - No workspace id is a usage error: exit code 2.
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { findConfigVolume } = await import('../projects/config-volume');
const { cleanupFixtures, workspace } = await import('./helpers/config-import');

const API = new URL('../..', import.meta.url).pathname;
let dir = '';
beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-script');
});
afterEach(async () => {
  await cleanupFixtures();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function script(args: string[]) {
  const run = Bun.spawnSync(['bun', '--no-env-file', 'run', 'src/scripts/config-volume-import.ts', ...args], { cwd: API, env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode, stdout: run.stdout.toString() };
}

describe('config-volume-import script', () => {
  test('a dry run writes nothing and prints no path; a second run with the result file skips the workspace that is done', async () => {
    dir = await mkdtemp(join(tmpdir(), 'config-import-script-'));
    const out = join(dir, 'result.jsonl');
    const good = await workspace('config-import-script-good', { 'kortix.yaml': 'kortix_version: 3\n', 'agents/secret-name.md': 'A.\n', 'README.md': '# W\n' });
    const bad = await workspace('config-import-script-bad', {
      'kortix.yaml': 'kortix_version: 3\nagents:\n  helper:\n    prompt_file: apps/site/private-prompt.md\n',
      'apps/site/private-prompt.md': 'You help.\n',
    });

    const first = script(['--dry-run', '--out', out, good.projectId, bad.projectId]);
    expect(first.code).toBe(1);
    const lines = first.stdout.trim().split('\n');
    expect(lines.find((l) => l.startsWith(good.projectId))).toMatch(new RegExp(`^${good.projectId}  would_import  files 2  bytes \\d+  changed 0  manifest 1  convention 1  reference 0  closure 0  \\d+ ms$`));
    expect(lines.find((l) => l.startsWith(bad.projectId))).toMatch(new RegExp(`^${bad.projectId}  refused  config_import_content_conflict  \\d+ ms$`));
    expect(first.stdout).toContain('codes: config_import_content_conflict 1');
    for (const secret of ['secret-name', 'private-prompt', 'apps/site', 'file://', good.repo.upstream]) expect(first.stdout).not.toContain(secret);
    expect(await findConfigVolume(good.projectId)).toBeNull();

    const records = (await readFile(out, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(records).toHaveLength(2);
    expect(records.find((r) => r.project_id === good.projectId)).toMatchObject({ dry_run: true, state: 'would_import', files: 2, classes: { manifest: 1, convention: 1 } });
    expect(records.find((r) => r.project_id === bad.projectId)).toMatchObject({ dry_run: true, state: 'refused', code: 'config_import_content_conflict', paths: ['apps/site/private-prompt.md'] });

    const second = script(['--dry-run', '--out', out, good.projectId, bad.projectId]);
    expect(second.code).toBe(1);
    expect(second.stdout).toContain(`${good.projectId}  skipped`);
    expect(second.stdout).toMatch(new RegExp(`${bad.projectId}  refused`));
    expect((await readFile(out, 'utf8')).trim().split('\n')).toHaveLength(3);

    expect(script([]).code).toBe(2);
    expect(script(['--max-failures', 'x', good.projectId]).code).toBe(2);
  });
});
