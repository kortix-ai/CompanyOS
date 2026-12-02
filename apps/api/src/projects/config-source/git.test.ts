/**
 * The git ConfigSource and ConfigWriter return exactly what the git functions
 * they wrap return, on a real local upstream (the shared partial-store
 * fixture). Commit dates are pinned, so two upstreams seeded alike produce
 * byte-identical commits: the writer test compares commit ids, not a summary.
 */
import { manifestCandidatePaths } from '@kortix/manifest-schema';
import type { ConfigAuthor } from '@kortix/api-contract';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RepoFileNotFoundError, listRepoFiles, readManifestFromRepo, readRepoFile, resolveCommitSha } from '../git';
import { createPartialStoreFixture, type PartialStoreFixture } from '../git/__tests__/partial-store-fixture';
import { GitFileRevisionConflictError, commitMultipleFilesToBranch } from '../git/commit-writer';
import { readManifest } from '../manifest-io';
import { configSourceFor, configWriterFor } from './index';

const exec = promisify(execFile);

const SEED = {
  'kortix.yaml': 'connectors: []\n',
  'agents/worker.md': 'You are the worker.\n',
  'skills/notes/SKILL.md': '# Notes\n',
};
const AUTHOR: ConfigAuthor = { kind: 'person', id: 'user-synthetic-1', label: 'Synthetic Person' };
const PINNED_DATES = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

const fixtures: PartialStoreFixture[] = [];
let savedDates: Record<string, string | undefined> = {};

async function fixture(): Promise<PartialStoreFixture> {
  const created = await createPartialStoreFixture(SEED);
  fixtures.push(created);
  return created;
}

async function upstreamTip(f: PartialStoreFixture): Promise<string> {
  return (await exec('git', ['rev-parse', 'refs/heads/main'], { cwd: f.upstream })).stdout.trim();
}

/** The commit object as git stores it: tree, parent, author, committer, message. */
async function commitObject(f: PartialStoreFixture, sha: string): Promise<string> {
  return (await exec('git', ['cat-file', 'commit', sha], { cwd: f.upstream })).stdout;
}

beforeEach(() => {
  savedDates = Object.fromEntries(Object.keys(PINNED_DATES).map((key) => [key, process.env[key]]));
  Object.assign(process.env, PINNED_DATES);
});

afterEach(async () => {
  // Newest first: each fixture restores the cache dir the previous one saw.
  while (fixtures.length) await fixtures.pop()!.cleanup();
  for (const [key, value] of Object.entries(savedDates)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('git ConfigSource', () => {
  test('head is the default-branch commit resolveCommitSha returns', async () => {
    const f = await fixture();
    const tip = await f.push({ 'agents/worker.md': 'You are the worker, v2.\n' }, 'edit worker');
    const source = configSourceFor(f.project);
    expect(await source.head()).toBe(tip);
    expect(await source.head()).toBe(await resolveCommitSha(f.project));
  });

  test('readFile at head and at an older version returns what readRepoFile returns', async () => {
    const f = await fixture();
    const first = await upstreamTip(f);
    await f.push({ 'agents/worker.md': 'You are the worker, v2.\n' }, 'edit worker');
    const source = configSourceFor(f.project);

    expect(await source.readFile('agents/worker.md')).toBe(await readRepoFile(f.project, 'agents/worker.md'));
    expect(await source.readFile('agents/worker.md')).toBe('You are the worker, v2.\n');
    expect(await source.readFile('agents/worker.md', { at: first })).toBe(await readRepoFile(f.project, 'agents/worker.md', first));
    expect(await source.readFile('agents/worker.md', { at: first })).toBe('You are the worker.\n');
  });

  test('readFile of an absent path throws RepoFileNotFoundError, as readRepoFile does', async () => {
    const f = await fixture();
    const source = configSourceFor(f.project);
    await expect(readRepoFile(f.project, 'agents/missing.md')).rejects.toBeInstanceOf(RepoFileNotFoundError);
    await expect(source.readFile('agents/missing.md')).rejects.toBeInstanceOf(RepoFileNotFoundError);
  });

  test('readTree at head, at an older version and under a prefix returns what listRepoFiles returns', async () => {
    const f = await fixture();
    const first = await upstreamTip(f);
    await f.push({ 'agents/reviewer.md': 'You review.\n', 'skills/notes/SKILL.md': null }, 'add reviewer, drop notes');
    const source = configSourceFor(f.project);

    const head = await source.readTree();
    expect(head).toEqual(await listRepoFiles(f.project));
    expect(head.map((entry) => entry.path).sort()).toEqual(['agents/reviewer.md', 'agents/worker.md', 'kortix.yaml']);
    const older = await source.readTree({ at: first });
    expect(older).toEqual(await listRepoFiles(f.project, first));
    expect(older.map((entry) => entry.path).sort()).toEqual(['agents/worker.md', 'kortix.yaml', 'skills/notes/SKILL.md']);
    expect(await source.readTree({ prefix: 'agents' })).toEqual(await listRepoFiles(f.project, undefined, 'agents'));
    expect(await source.readTree({ at: first, prefix: 'skills' })).toEqual(await listRepoFiles(f.project, first, 'skills'));
  });

  test('readManifest returns what readManifest returns', async () => {
    const f = await fixture();
    await f.push({ 'kortix.yaml': 'connectors: []\ndefault_agent: worker\n' }, 'set default agent');
    const source = configSourceFor(f.project);
    const viaSeam = await source.readManifest();
    expect(viaSeam).toEqual(await readManifest(f.project));
    expect(viaSeam?.commit).toBe(await upstreamTip(f));
  });

  test('readManifestAt an older version returns what readManifestFromRepo returns', async () => {
    const f = await fixture();
    const first = await upstreamTip(f);
    await f.push({ 'kortix.yaml': 'connectors: []\ndefault_agent: worker\n' }, 'set default agent');
    const source = configSourceFor(f.project);
    const candidates = manifestCandidatePaths(f.project.manifestPath);

    const older = await source.readManifestAt(first);
    expect(older).toEqual(await readManifestFromRepo(f.project, candidates, first));
    expect(older?.content).toBe('connectors: []\n');
    expect(older?.commit).toBe(first);
  });
});

describe('git ConfigWriter', () => {
  test('applyChange creates the commit commitMultipleFilesToBranch creates', async () => {
    const viaSeam = await fixture();
    const viaWriter = await fixture();
    const base = await upstreamTip(viaSeam);
    expect(await upstreamTip(viaWriter)).toBe(base);
    const files = [{ path: 'agents/worker.md', content: 'You are the worker, v3.\n' }, { path: 'agents/new.md', content: 'New.\n' }];

    const result = await configWriterFor(viaSeam.project).applyChange({
      files, removes: ['skills/notes/SKILL.md'], base, author: AUTHOR, message: 'edit worker',
    });
    const written = await commitMultipleFilesToBranch(viaWriter.project, {
      files, deletes: ['skills/notes/SKILL.md'], message: 'edit worker', authorName: AUTHOR.label, expectedCommit: base,
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.version.id).toBe(written.commitSha);
    expect(result.version.id).toBe(await upstreamTip(viaSeam));
    expect(await commitObject(viaSeam, result.version.id)).toBe(await commitObject(viaWriter, written.commitSha));
    expect(result.version).toMatchObject({
      author: AUTHOR,
      message: 'edit worker',
      paths: ['agents/worker.md', 'agents/new.md', 'skills/notes/SKILL.md'],
    });
    expect(Number.isNaN(Date.parse(result.version.created_at))).toBe(false);
    expect(await configSourceFor(viaSeam.project).head()).toBe(result.version.id);
  });

  test('applyChange on a moved base saves nothing and answers base_moved where the writer throws a conflict', async () => {
    const f = await fixture();
    const base = await upstreamTip(f);
    const moved = await f.push({ 'agents/worker.md': 'Pushed from a laptop.\n' }, 'laptop edit');
    const change = { files: [{ path: 'kortix.yaml', content: 'connectors: []\ndefault_agent: worker\n' }], removes: [] };

    await expect(commitMultipleFilesToBranch(f.project, { ...change, message: 'set default', expectedCommit: base }))
      .rejects.toBeInstanceOf(GitFileRevisionConflictError);
    expect(await upstreamTip(f)).toBe(moved);

    const result = await configWriterFor(f.project).applyChange({ ...change, base, author: AUTHOR, message: 'set default' });
    expect(result).toEqual({ status: 'base_moved' });
    expect(await upstreamTip(f)).toBe(moved);
  });
});
