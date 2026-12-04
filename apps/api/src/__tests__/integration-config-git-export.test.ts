/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the git export of config volumes
 * (Config Volume Plan P7.1, projects/config-git-export/).
 *
 * - A managed repository: three versions (one adds, one edits, one removes a
 *   config file) are three commits on `main`, oldest first, each with the
 *   version's author, message and `Kortix-Config-Version` trailer. A file
 *   that is not config is never touched; a config file git holds that the
 *   volume held and dropped is removed.
 * - An own repository: the commits land on branch `kortix`, created from
 *   `main`; `main` is unchanged; a config file the volume never held stays.
 * - An own repository with no commit at all: `kortix` is a root commit.
 * - A lost status row: the next run reads the trailer from git and exports
 *   only the new version.
 * - A binary config file and an executable file round-trip byte for byte,
 *   with their mode.
 * - A project with no remote is `skipped` with `no_remote`.
 * - The flag off (from the start, or turned off after an export) is
 *   `skipped` with `flag_off`: nothing is pushed.
 * - The head is covered: a volume with only its creation commit, and a
 *   Postgres head that lags Platinum's, are `ok` with `last_version_id` = the
 *   head, and the next tick does not look at them.
 *
 * Refusals, backoff and a moved tip: `integration-config-git-export-retries.test.ts`.
 * How failures count: `…-failures.test.ts`. Which project goes first and
 * skips: `…-schedule.test.ts`. How a commit's paths are built:
 * `…-paths.test.ts`. Which paths the export may touch, and drift:
 * `…-scope.test.ts`. The trailer anchor and a landed push: `…-anchor.test.ts`.
 * The workspace validator: `…-validator.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { configGitExports } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, THREE, at, fake, fileAt, filesAt, install, log, out, remove, root, setFlag, setHead, statusOf, tipOf, trailerOf, v, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export');
  install();
});
afterAll(remove);

describe('the config git export', () => {
  test('a managed repository: three versions are three commits on main, in order, with author, message and trailer; files that are not config stay', async () => {
    const w = await workspace(THREE);
    const seed = tipOf(w.bare);
    // Version 1 added the skill and dropped the old workflow (the path index names both).
    await recordVersionPaths(w.projectId, v(1), ['skills/notes/SKILL.md', 'workflows/old.yaml'], { kind: 'person', id: 'user-synthetic-1', label: 'Ada Example' }, 'Add the notes skill', at(-30));
    fake.onBehalfOf.set(v(2), { kind: 'agent', id: 'session-synthetic-2', label: 'Writer agent' });
    fake.messages.set(v(2), 'Sharpen the writer prompt');

    expect(await runConfigGitExportTick(at(0))).toBeGreaterThanOrEqual(3);

    const commits = log(w.bare, 'main', 4).reverse();
    expect(commits[0]!.sha).toBe(seed);
    const [add, edit, remove] = commits.slice(1);
    expect(add).toMatchObject({ author: 'Ada Example', email: 'noreply@kortix.ai' });
    expect(add!.body).toBe(`Add the notes skill\n\nKortix-Config-Version: ${v(1)}\nKortix-Actor: user-synthetic-1\nKortix-Session: none`);
    expect(edit).toMatchObject({ author: 'Writer agent', email: 'noreply@kortix.ai' });
    expect(edit!.body).toBe(`Sharpen the writer prompt\n\nKortix-Config-Version: ${v(2)}\nKortix-Actor: none\nKortix-Session: session-synthetic-2`);
    expect(remove).toMatchObject({ author: 'Kortix', email: 'noreply@kortix.ai' });
    expect(remove!.body).toBe(`Config version ${v(3)}\n\nKortix-Config-Version: ${v(3)}\nKortix-Actor: none\nKortix-Session: none`);

    // The first commit: the skill added, the config file the volume dropped removed, nothing else changed.
    expect(filesAt(w.bare, add!.sha)).toEqual(['README.md', 'agents/writer.md', 'apps/site/index.html', 'kortix.yaml', 'notes/plan.txt', 'skills/notes/SKILL.md']);
    expect(fileAt(w.bare, edit!.sha, 'agents/writer.md').toString()).toBe('You write well.\n');
    expect(filesAt(w.bare, 'main')).toEqual(['README.md', 'agents/writer.md', 'apps/site/index.html', 'kortix.yaml', 'notes/plan.txt']);
    for (const path of ['README.md', 'apps/site/index.html', 'notes/plan.txt']) {
      expect(out(root, '--git-dir', w.bare, 'rev-parse', `main:${path}`)).toBe(out(root, '--git-dir', w.bare, 'rev-parse', `${seed}:${path}`));
    }
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastCommitSha: remove!.sha, attempts: 0, lastErrorCode: null });

    // Nothing new: the next tick commits nothing.
    await runConfigGitExportTick(at(1));
    expect(tipOf(w.bare)).toBe(remove!.sha);
  });

  test('an own repository: the commits land on branch kortix, created from main; main is unchanged; a config file the volume never held stays', async () => {
    const w = await workspace(THREE, { managed: false });
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(at(0));
    expect(tipOf(w.bare, 'main')).toBe(seed);
    const commits = log(w.bare, 'kortix', 4).reverse();
    expect(commits[0]!.sha).toBe(seed);
    expect(commits.slice(1).map((c) => c.body.match(/Kortix-Config-Version: (\S+)/)?.[1])).toEqual([v(1), v(2), v(3)]);
    expect(filesAt(w.bare, 'kortix')).toEqual(['README.md', 'agents/writer.md', 'apps/site/index.html', 'kortix.yaml', 'notes/plan.txt', 'workflows/old.yaml']);
  });

  test('an own repository with no commit at all: branch kortix starts as a root commit', async () => {
    const w = await workspace(THREE, { managed: false, gitFiles: null });
    await runConfigGitExportTick(at(0));
    const commits = log(w.bare, 'kortix', 5).reverse();
    expect(commits.map((c) => c.body.match(/Kortix-Config-Version: (\S+)/)?.[1])).toEqual([v(1), v(2), v(3)]);
    expect(out(root, '--git-dir', w.bare, 'rev-list', '--max-parents=0', 'kortix')).toBe(commits[0]!.sha);
    expect(filesAt(w.bare, 'kortix')).toEqual(['agents/writer.md', 'kortix.yaml']);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3) });
  });

  test('a lost status row: the next run reads the trailer and exports only the new version', async () => {
    const w = await workspace(THREE);
    await runConfigGitExportTick(at(0));
    const exported = tipOf(w.bare);
    await db.delete(configGitExports).where(eq(configGitExports.projectId, w.projectId));

    await runConfigGitExportTick(at(1));
    expect(tipOf(w.bare)).toBe(exported);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastCommitSha: exported });

    await db.delete(configGitExports).where(eq(configGitExports.projectId, w.projectId));
    const v4 = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(w.projectId, v4);
    await runConfigGitExportTick(at(2));
    const [latest, before] = log(w.bare, 'main', 2);
    expect(before!.sha).toBe(exported);
    expect(latest!.body).toContain(`Kortix-Config-Version: ${v4}`);
    expect(out(root, '--git-dir', w.bare, 'diff', '--name-only', exported, 'main')).toBe('prompts/hello.md');
  });

  test('a binary config file and an executable one round-trip byte for byte, with their mode', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3, 0x28, 0x80, 0x9f, 0x0a]);
    const w = await workspace([{}, { ...BASE, 'skills/notes/logo.png': bytes, 'tools/run.sh': '#!/bin/sh\necho run\n' }]);
    fake.modesAt.set(v(1), new Map([['tools/run.sh', 0o755]]));
    const v2 = fake.land(w.volumeId, { 'skills/notes/logo.png': new Uint8Array([...bytes, 0x00, 0x01]) } as unknown as Record<string, string>);
    await setHead(w.projectId, v2);

    await runConfigGitExportTick(at(0));
    const [second, first] = log(w.bare, 'main', 2);
    expect(Buffer.compare(fileAt(w.bare, first!.sha, 'skills/notes/logo.png'), Buffer.from(bytes))).toBe(0);
    expect(Buffer.compare(fileAt(w.bare, second!.sha, 'skills/notes/logo.png'), Buffer.from([...bytes, 0x00, 0x01]))).toBe(0);
    expect(out(root, '--git-dir', w.bare, 'ls-tree', 'main', 'tools/run.sh').split(' ')[0]).toBe('100755');
  });

  test('a project with no remote is skipped and says so', async () => {
    const w = await workspace(THREE, { repo: false });
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'skipped', attempts: 1, lastErrorCode: 'no_remote', lastVersionId: null, nextAttemptAt: at(10).toISOString() });
  });

  test('the flag off, from the start or turned off after an export: skipped flag_off, nothing pushed', async () => {
    const off = await workspace(THREE, { flag: false });
    const seed = tipOf(off.bare);
    const on = await workspace(THREE);
    await runConfigGitExportTick(at(0));
    expect(tipOf(off.bare)).toBe(seed);
    expect(await statusOf(off.projectId)).toMatchObject({ status: 'skipped', lastErrorCode: 'flag_off' });

    const exported = tipOf(on.bare);
    await setFlag(on.projectId, false);
    const v4 = fake.land(on.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(on.projectId, v4);
    await runConfigGitExportTick(at(1));
    expect(tipOf(on.bare)).toBe(exported);
    expect(await statusOf(on.projectId)).toMatchObject({ status: 'skipped', lastErrorCode: 'flag_off', lastVersionId: v(3) });
  });

  test('the head is covered: only a creation commit, or a Postgres head behind Platinum; the next tick does not look again', async () => {
    const empty = await workspace([{}]);
    const seed = tipOf(empty.bare);
    const lagging = await workspace(THREE);
    // A save that landed on Platinum but whose head Postgres did not record.
    const v4 = fake.land(lagging.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await runConfigGitExportTick(at(0));

    expect(tipOf(empty.bare)).toBe(seed);
    expect(await statusOf(empty.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(0), updatedAt: at(0).toISOString() });
    expect(trailerOf(log(lagging.bare, 'main', 1)[0]!.body)).toBe(v4);
    // The head names version 3, the newest export commit is version 4's: no commit is paired with the head.
    expect(await statusOf(lagging.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastCommitSha: null, updatedAt: at(0).toISOString() });

    await runConfigGitExportTick(at(1));
    expect(await statusOf(empty.projectId)).toMatchObject({ updatedAt: at(0).toISOString() });
    expect(await statusOf(lagging.projectId)).toMatchObject({ updatedAt: at(0).toISOString() });
  });
});
