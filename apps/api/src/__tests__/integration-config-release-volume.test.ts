/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a local
 * upstream): config releases built from config volume versions (Config Volume
 * Plan P3.6).
 *
 * - Flag off: the desired release is the git release, as before, and no
 *   Platinum call runs.
 * - Flag on with a volume head: the release of the head version. Every read
 *   names that version, no git call runs, and the id names the version.
 * - Exact bytes: a binary file and an executable file keep their bytes and mode.
 * - Determinism: two builds of one version give byte-identical archives.
 * - The archive route on a store miss rebuilds from THIS project's volume and
 *   serves only a tree that matches; anything else is 404 and stores nothing.
 * - Over the archive cap: no release, a named error, a log line with the size.
 * - Convergence on a volume release makes no git call; the ledger records the
 *   version id, and the fallback rebuilds from the volume.
 * - Publish: the `config_release_heads` row names the version; the box env
 *   carries the stand-in `source_commit`.
 * - The new-version function invalidates, publishes, converges every running
 *   session of the project, and re-applies the network policy. It publishes
 *   only the served head: flag off, or an older version, writes no row.
 * - The route's bounds: a known tree id answers with no provider read, one
 *   rebuild per archive at a time, a busy answer past the process bound, the
 *   gzip off the event loop with the same bytes.
 * - An over-cap version is read once. A flag flip never hands a new box a
 *   head row of the other kind. A mode-only change is another tree.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

const tar = await import('tar');
const { eq } = await import('drizzle-orm');
const { projects, projectSessions, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { logger } = await import('../lib/logger');
const gitApi = await import('../projects/git');
const gitFiles = await import('../projects/git/files');
const mirror = await import('../projects/git/mirror');
const commits = await import('../projects/git/commits');
const { gitConfigSource } = await import('../projects/config-source/git');
const builder = await import('../config-releases/builder');
const { buildConfigRelease, toDescriptor, configReleaseId, __clearConfigReleaseCachesForTests, CONFIG_RELEASE_FORMAT_V3, treeJobs, TreeJobBusyError } = builder;
const volumeOutcomeOf = builder.knownVolumeOutcome;
const releaseTree = await import('../config-releases/release-tree');
const { ConfigArchiveTooLargeError, ConfigListTimeoutError, MAX_CONFIG_TAR_BYTES } = releaseTree;
const volumeRelease = await import('../config-releases/volume-release');
const { servedConfigVolumeHead: servedVolumeHead, volumeServedWriteRule } = await import('../projects/lib/config-volume-head');
const { configVolumes } = await import('@kortix/db');
const {
  __clearVolumeTreesForTests,
  __setVolumeBuildBoundsForTests,
  __setVolumeTreeMemoBudgetForTests,
  withVolumeBuildSlot,
  VolumeReleaseTooLargeError,
  buildVolumeArchive,
  readVolumeTree,
  volumeBlobId,
  volumeReleaseId,
  volumeSourceCommit,
  volumeTreeId,
} = await import('../config-releases/volume-release');
const { resolveDesiredRelease } = await import('../config-releases/desired');
const { serveVolumeArchive } = await import('../config-releases/serve-archive');
const { configReleaseEnvForSession, publishConfigRelease, readReleaseHead } = await import('../config-releases/publish');
const publishModule = await import('../config-releases/publish');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { configArchiveKey } = await import('../config-releases/store');
const { MemoryConfigArchiveStore, MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const { agentConfigEtag } = await import('../projects/lib/compile-agent-config');
const { __resetCompiledAtCommitForTests } = await import('../projects/lib/compile-agent-config');
const compileAgent = await import('../projects/lib/compile-agent-config');
const { convergeConfigIfBehind } = await import('../projects/lib/turn-start-convergence');
const turnStart = await import('../projects/lib/turn-start-convergence');
const convergence = await import('../projects/lib/session-config-convergence');
const networkApply = await import('../projects/lib/session-network-apply');
const { notifyConfigVersionSaved, listRunningSessionsOfProject } = await import('../projects/lib/config-convergence-triggers');
const envBuild = await import('../projects/lib/session-sandbox-env-build');
const { seedSession } = await import('./helpers/integration-fixtures');
const { moveConfigVolumeHead } = await import('../projects/config-volume/rows');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const manifest = (agent: string) =>
  `default_agent: ${agent}\nagents:\n  ${agent}:\n    primary: true\n    description: ${agent} agent\n    prompt_file: agents/${agent}.md\n`;
const GIT = { 'kortix.yaml': manifest('from-git'), 'agents/from-git.md': 'You read git.\n' };
/** Not UTF-8: a text read would replace these bytes, and the blob id would be wrong. */
const BINARY = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3, 0x28, 0x0a]);
const VERSION_1 = {
  'kortix.yaml': manifest('from-volume'),
  'agents/from-volume.md': 'You read the config volume.\n',
  'AGENTS.md': '# Rules\n',
};
const VERSION_2 = {
  ...VERSION_1,
  'agents/from-volume.md': 'You read the second config version.\n',
  'assets/logo.bin': BINARY,
  'tools/run.sh': '#!/bin/sh\necho run\n',
  // A leftover OpenCode config never ships, as in a git release.
  '.kortix/opencode/opencode.json': '{}\n',
};

const upstream = createLocalGitUpstream('config-release-volume', GIT);
const fake = fakePlatinum();
let store = new MemoryConfigArchiveStore();
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-release-volume');
  fake.install();
  fake.modes.set('tools/run.sh', 0o755);
  fake.modes.set('kortix.yaml', 0o644);
});
afterAll(() => {
  fake.uninstall();
  upstream.remove();
});
beforeEach(() => {
  store = new MemoryConfigArchiveStore();
  __clearConfigReleaseCachesForTests();
  __clearVolumeTreesForTests();
  __resetCompiledAtCommitForTests();
});
afterEach(() => fake.clearFaults());

const rowOf = async (projectId: string) => (await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)))[0]!;
const gitProject = (row: Awaited<ReturnType<typeof rowOf>>) => ({
  projectId: row.projectId,
  repoUrl: row.repoUrl!,
  defaultBranch: row.defaultBranch,
  manifestPath: row.manifestPath ?? 'kortix.yaml',
  gitAuthToken: null,
  metadata: row.metadata as unknown,
});

/** A workspace with a git upstream and a config volume (head = the last version). */
async function workspace(label: string, flag: boolean, versions: Record<string, Record<string, string | Uint8Array>> = { [V(1)]: VERSION_1, [V(2)]: VERSION_2 }) {
  const w = await workspaceWithVolume(fake, label, versions);
  await db.update(projects).set({ repoUrl: upstream.repoUrl, metadata: { experimental: { config_volume: flag } } }).where(eq(projects.projectId, w.projectId));
  const row = await rowOf(w.projectId);
  return { ...w, project: gitProject(row), sha: await gitConfigSource(row).head() };
}

/** Every git entry point a release can reach: the mirror, the tree threads, the compile's git reads, the tip resolves. */
async function counted<T>(work: () => Promise<T>): Promise<{ value: T; platinum: number; git: number }> {
  const spies = [
    spyOn(mirror, 'refreshMirror'),
    spyOn(mirror, 'runGitCapture'),
    spyOn(treeJobs, 'run'),
    spyOn(gitApi, 'readManifestFromRepo'),
    spyOn(gitApi, 'readRepoFile'),
    spyOn(gitFiles, 'prefetchRepoFiles'),
    spyOn(commits, 'resolveCommitSha'),
    spyOn(commits, 'readMirrorCommitSha'),
  ];
  const before = fake.calls.length;
  try {
    const value = await work();
    return { value, platinum: fake.calls.length - before, git: spies.reduce((n, spy) => n + spy.mock.calls.length, 0) };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** The desired release as the descriptor route resolves it, with this test's store and ledger. */
function desired(project: ReturnType<typeof gitProject>, ledger = new MemoryConfigReleaseLedger(), opts: { recordAssignment?: boolean; sessionAgent?: string | null } = {}) {
  return resolveDesiredRelease(
    {
      project,
      baseRef: 'main',
      sessionAgent: opts.sessionAgent ?? null,
      repositoryAccess: true,
      format: CONFIG_RELEASE_FORMAT_V3,
      recordAssignment: opts.recordAssignment ?? false,
    },
    {
      ledger,
      build: (p, commit, variant) => buildConfigRelease(p, commit, variant, { store }),
      resolveBase: commits.resolveCommitSha,
      readBase: commits.readMirrorCommitSha,
      checkBase: commits.resolveCommitSha,
      loadRoster: loadAgentRosterAtCommit,
      volumeHead: servedVolumeHead,
    },
  );
}

/** Members of a release archive, read with the `tar` package and options the daemon reads it with (`boot-config.ts`). */
async function archiveMembers(archive: Buffer): Promise<Map<string, { bytes: Buffer; mode: number }>> {
  const members = new Map<string, { bytes: Buffer; mode: number }>();
  for await (const entry of tar.entries(gunzipSync(archive), { strict: true })) {
    if (entry.type === 'Directory') continue;
    expect(entry.type).toBe('File');
    members.set(entry.path, { bytes: Buffer.from(await entry.bytes()), mode: entry.mode ?? 0 });
  }
  return members;
}

const HEX64 = /^[0-9a-f]{64}$/;
const gitBlobSha256 = (bytes: Uint8Array) => createHash('sha256').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');

describe('flag off: the git release, unchanged', () => {
  test('the desired release is built from the git tip: a git id, git files, no Platinum call', async () => {
    const w = await workspace('crv-off', false);
    const run = await counted(() => desired(w.project));
    const { descriptor, baseSha } = run.value;
    expect(baseSha).toBe(w.sha);
    expect(descriptor.source_commit).toBe(w.sha);
    expect(descriptor.source_version).toBeUndefined();
    expect(descriptor.config_tree_id).toMatch(/^[0-9a-f]{40}$/);
    expect(descriptor.release_id).toBe(configReleaseId(descriptor.config_tree_id, descriptor.compiled_governance_etag));
    expect(descriptor.files!.map(([path]) => path).sort()).toEqual(['README.md', 'agents/from-git.md', 'kortix.yaml']);
    expect(run.platinum).toBe(0);
    expect(run.git).toBeGreaterThan(0);
  });

  test('a git sha builds the same release with the flag off and on: same id, files, archive bytes', async () => {
    const off = await workspace('crv-sha-off', false);
    const on = { ...off.project, metadata: { experimental: { config_volume: true } } };
    const a = await buildConfigRelease(off.project, off.sha, 'project', { store, noCache: true });
    const storeB = new MemoryConfigArchiveStore();
    __clearConfigReleaseCachesForTests();
    const b = await counted(() => buildConfigRelease(on, off.sha, 'project', { store: storeB, noCache: true }));
    expect([b.value.release_id, b.value.files]).toEqual([a.release_id, a.files]);
    const key = configArchiveKey(off.project.projectId, a.config_tree_id!);
    expect(storeB.objects.get(key)!.equals(store.objects.get(key)!)).toBe(true);
    expect(b.platinum).toBe(0);
  });
});

describe('flag on with a volume head: the release of the head version', () => {
  test('every read names the head version, no git call, and the id names the version', async () => {
    const w = await workspace('crv-on', true);
    const from = fake.reads.length;
    const run = await counted(() => desired(w.project));
    const { descriptor, baseSha } = run.value;
    expect(baseSha).toBe(V(2));
    expect(run.git).toBe(0);
    const reads = fake.reads.slice(from);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((read) => read.at === V(2))).toBe(true);
    // Every shipped file's bytes were read at V(2).
    const contentPaths = new Set(reads.filter((read) => read.route === 'content').map((read) => read.path.replace(/^\//, '')));
    for (const [path] of descriptor.files!) expect(contentPaths.has(path)).toBe(true);

    expect(descriptor.source_version).toBe(V(2));
    expect(descriptor.source_commit).toBe(volumeSourceCommit(V(2)));
    expect(descriptor.source_commit).toMatch(HEX64);
    expect(descriptor.config_tree_id).toMatch(HEX64);
    expect(descriptor.release_id).toBe(volumeReleaseId(descriptor.config_tree_id!, descriptor.compiled_governance_etag, V(2)));
    expect(descriptor.archive!.url).toBe(`/v1/projects/${w.projectId}/config-archives/${descriptor.config_tree_id}?version=${V(2)}`);
    expect(store.objects.has(configArchiveKey(w.projectId, descriptor.config_tree_id!))).toBe(true);
    // The governance compiled from the volume at V(2).
    expect(JSON.parse(descriptor.compiled_governance!).agent['from-volume'].prompt).toBe('You read the second config version.\n');
    expect(descriptor.files!.map(([path]) => path)).not.toContain('.kortix/opencode/opencode.json');
    // The descriptor is what today's daemon parses: a 64-hex object id for source_commit and every blob.
    expect(descriptor.files!.every(([, , blob]) => HEX64.test(blob))).toBe(true);
  });

  test('a new version is a new release, also when its bytes equal the previous version', async () => {
    const w = await workspace('crv-new-id', true, { [V(1)]: VERSION_1, [V(2)]: VERSION_2, [V(3)]: VERSION_2 });
    const two = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
    const three = await buildConfigRelease(w.project, V(3), 'project', { store, noCache: true });
    expect(three.config_tree_id).toBe(two.config_tree_id);
    expect(three.release_id).not.toBe(two.release_id);
    const one = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
    expect(one.config_tree_id).not.toBe(two.config_tree_id);
  });

  test('a one-agent release is built from the volume too: its files, no git call', async () => {
    const w = await workspace('crv-agent', true);
    const run = await counted(() => buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true }));
    expect(run.git).toBe(0);
    expect(run.value.release_id).toMatch(HEX64);
    expect(run.value.tools_only).toBe(true);
    expect(run.value.files!.map(([path]) => path)).toEqual(['AGENTS.md']);
    expect(run.value.archive!.url).toContain(`?version=${V(2)}&agent=from-volume`);
  });
});

describe('exact bytes and modes', () => {
  test('a binary file keeps its bytes and an executable keeps its mode, in the file list and the archive', async () => {
    const w = await workspace('crv-bytes', true);
    const release = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
    const files = new Map(release.files!.map(([path, mode, blob]) => [path, { mode, blob }]));
    expect(files.get('assets/logo.bin')).toEqual({ mode: '100644', blob: gitBlobSha256(BINARY) });
    expect(files.get('tools/run.sh')!.mode).toBe('100755');
    expect(files.get('kortix.yaml')!.mode).toBe('100644');
    const members = await archiveMembers(store.objects.get(configArchiveKey(w.projectId, release.config_tree_id!))!);
    expect([...members.keys()].sort()).toEqual([...files.keys()].sort());
    expect(members.get('assets/logo.bin')!.bytes.equals(Buffer.from(BINARY))).toBe(true);
    expect(members.get('tools/run.sh')!.mode & 0o777).toBe(0o755);
    expect(members.get('kortix.yaml')!.mode & 0o777).toBe(0o644);
    for (const [path, member] of members) expect(volumeBlobId(member.bytes)).toBe(files.get(path)!.blob);
  });

  test('a path over 100 bytes and a non-ASCII path keep their names in the archive', async () => {
    const long = `skills/${'a'.repeat(120)}/SKILL.md`;
    const w = await workspace('crv-paths', true, { [V(1)]: { ...VERSION_1, [long]: 'long\n', 'skills/café/SKILL.md': 'accent\n' } });
    const release = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
    const members = await archiveMembers(store.objects.get(configArchiveKey(w.projectId, release.config_tree_id!))!);
    expect(members.get(long)!.bytes.toString()).toBe('long\n');
    expect(members.get('skills/café/SKILL.md')!.bytes.toString()).toBe('accent\n');
  });
});

describe('determinism', () => {
  test('two builds of one version give byte-identical archives', async () => {
    const w = await workspace('crv-determinism', true);
    const a = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
    const first = store.objects.get(configArchiveKey(w.projectId, a.config_tree_id!))!;
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    store = new MemoryConfigArchiveStore();
    const b = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
    const second = store.objects.get(configArchiveKey(w.projectId, b.config_tree_id!))!;
    expect(b.release_id).toBe(a.release_id);
    expect(second.equals(first)).toBe(true);
    // The input order does not matter either.
    const tree = await readVolumeTree(w.project, V(2));
    const items = [...tree.files.values()];
    expect((await buildVolumeArchive(V(2), [...items].reverse())).equals(await buildVolumeArchive(V(2), items))).toBe(true);
  });

  test('the gzip off the event loop gives the bytes the synchronous gzip gave', async () => {
    const w = await workspace('crv-gzip', true);
    const archive = await buildVolumeArchive(V(2), [...(await readVolumeTree(w.project, V(2))).files.values()]);
    const before = gzipSync(gunzipSync(archive), { level: 6 });
    before[9] = 0xff;
    expect(archive.equals(before)).toBe(true);
  });

  test('a change of mode alone is another tree', async () => {
    const w = await workspace('crv-mode', true, { [V(1)]: VERSION_2, [V(2)]: VERSION_2 });
    const one = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
    fake.modes.set('tools/run.sh', 0o644);
    try {
      const two = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
      expect(two.files!.find(([path]) => path === 'tools/run.sh')![1]).toBe('100644');
      expect(two.config_tree_id).not.toBe(one.config_tree_id);
      const same = one.files!.map(([path, , blob]): [string, '100644', string] => [path, '100644', blob]);
      expect(volumeTreeId(same)).toBe(two.config_tree_id!);
    } finally {
      fake.modes.set('tools/run.sh', 0o755);
    }
  });
});

describe('the archive route on a store miss', () => {
  async function release(label: string) {
    const w = await workspace(label, true, { [V(1)]: VERSION_1, [V(2)]: VERSION_2 });
    const built = await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true });
    return { w, treeId: built.config_tree_id! };
  }
  const serve = (project: ReturnType<typeof gitProject>, treeId: string, version: string) =>
    serveVolumeArchive(project, treeId, version, null, { store, publicOverride: null });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  test('the right version and tree: rebuilt from this project volume, served, then stored', async () => {
    const { w, treeId } = await release('crv-route-ok');
    const res = await serve(w.project, treeId, V(2));
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    const tree = await readVolumeTree(w.project, V(2));
    expect(volumeTreeId([...tree.files.values()].map(({ file }) => file))).toBe(treeId);
    await settle();
    expect(store.objects.get(configArchiveKey(w.projectId, treeId))!.equals(body)).toBe(true);
  });

  test('an unknown version: 404, nothing stored', async () => {
    const { w, treeId } = await release('crv-route-unknown');
    expect((await serve(w.project, treeId, V(9))).status).toBe(404);
    await settle();
    expect(store.puts).toBe(0);
  });

  test("another workspace's version: 404, nothing stored", async () => {
    const { w } = await release('crv-route-mine');
    const other = await workspace('crv-route-other', true, { [V(7)]: VERSION_2 });
    const otherTree = (await buildConfigRelease(other.project, V(7), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    expect((await serve(w.project, otherTree, V(7))).status).toBe(404);
    await settle();
    expect(store.puts).toBe(0);
  });

  test('a version whose tree differs from the requested id: 404, nothing stored', async () => {
    const { w, treeId } = await release('crv-route-differs');
    expect((await serve(w.project, treeId, V(1))).status).toBe(404);
    await settle();
    expect(store.puts).toBe(0);
  });
});

describe("the archive route's bounds", () => {
  const serve = (project: ReturnType<typeof gitProject>, treeId: string, version: string) =>
    serveVolumeArchive(project, treeId, version, null, { store, publicOverride: null });

  test('a tree id other than the one a build found: 404 with no provider read', async () => {
    const w = await workspace('crv-bound-known', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    __clearVolumeTreesForTests();
    const before = fake.calls.length;
    const res = await serve(w.project, createHash('sha256').update('another tree').digest('hex'), V(2));
    expect([res.status, await res.json()]).toEqual([404, { error: 'Not found' }]);
    expect(fake.calls.length - before).toBe(0);
    // The known tree still rebuilds.
    expect((await serve(w.project, treeId, V(2))).status).toBe(200);
  });

  test('two concurrent requests for one archive share one rebuild', async () => {
    const w = await workspace('crv-bound-flight', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    __clearVolumeTreesForTests();
    const builds = spyOn(volumeRelease, 'buildVolumeArchive');
    const from = fake.reads.length;
    try {
      const [a, b] = await Promise.all([serve(w.project, treeId, V(2)), serve(w.project, treeId, V(2))]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(Buffer.from(await a.arrayBuffer()).equals(Buffer.from(await b.arrayBuffer()))).toBe(true);
      expect(builds.mock.calls.length).toBe(1);
      const contents = fake.reads.slice(from).filter((read) => read.route === 'content').map((read) => read.path);
      expect(contents.length).toBe(new Set(contents).size);
    } finally {
      builds.mockRestore();
    }
  });

  test('past the process bound: the busy answer of the git branch, for the route and for a release build', async () => {
    const w = await workspace('crv-bound-busy', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    // V(1)'s governance compiles now; the gate below then holds only file reads.
    await buildConfigRelease(w.project, V(1), 'project', { store: new MemoryConfigArchiveStore(), noCache: true });
    __clearVolumeTreesForTests();
    __clearConfigReleaseCachesForTests();
    __setVolumeBuildBoundsForTests({ builds: 1, maxWaiting: 0 });
    const gate = fake.gate();
    try {
      const held = serve(w.project, treeId, V(2));
      while (gate.pending() === 0) await new Promise((r) => setTimeout(r, 0));
      const busy = await serve(w.project, treeId, V(1));
      expect(busy.status).toBe(503);
      expect(await busy.json()).toEqual({ error: new TreeJobBusyError(w.projectId).message });
      const release = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
      expect([release.release_id, release.deferred, release.reason]).toEqual([null, true, new TreeJobBusyError(w.projectId).message]);
      gate.release();
      expect((await held).status).toBe(200);
    } finally {
      gate.release();
      __setVolumeBuildBoundsForTests();
    }
  });

  test('one build per project at a time, and a free slot goes to the project served least recently', async () => {
    const started: string[] = [];
    const held = new Map<string, () => void>();
    const run = (projectId: string, label: string) =>
      withVolumeBuildSlot(projectId, () => {
        started.push(label);
        return new Promise<void>((resolve) => held.set(label, resolve));
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      // Two slots: a second build of A waits although a slot is free; B starts at once.
      const runs = [run('fair-a', 'A1'), run('fair-a', 'A2')];
      await settle();
      expect(started).toEqual(['A1']);
      runs.push(run('fair-b', 'B1'));
      await settle();
      expect(started).toEqual(['A1', 'B1']);
      held.get('B1')!();
      held.get('A1')!();
      await settle();
      expect(started).toEqual(['A1', 'B1', 'A2']);
      held.get('A2')!();
      await Promise.all(runs);

      // One slot, A running, A then C waiting: C (never served) goes before A's second build.
      __setVolumeBuildBoundsForTests({ builds: 1 });
      started.length = 0;
      const one = [run('fair-a', 'A3'), run('fair-a', 'A4'), run('fair-c', 'C1')];
      await settle();
      expect(started).toEqual(['A3']);
      held.get('A3')!();
      await settle();
      expect(started).toEqual(['A3', 'C1']);
      held.get('C1')!();
      await settle();
      expect(started).toEqual(['A3', 'C1', 'A4']);
      held.get('A4')!();
      await Promise.all(one);
    } finally {
      for (const release of held.values()) release();
      __setVolumeBuildBoundsForTests();
    }
  });

  test('an agent name the git branch refuses: 404 with no provider read', async () => {
    const w = await workspace('crv-bound-agent-name', true);
    const before = fake.calls.length;
    const res = await serveVolumeArchive(w.project, createHash('sha256').update('x').digest('hex'), V(2), 'agent:../x', { store, publicOverride: null });
    expect([res.status, await res.json()]).toEqual([404, { error: 'Not found' }]);
    expect(fake.calls.length - before).toBe(0);
  });

  test('an agent the version does not declare: 404, and again with no provider read and no compile', async () => {
    const w = await workspace('crv-bound-agent-unknown', true);
    const tree = createHash('sha256').update('x').digest('hex');
    const ask = () => serveVolumeArchive(w.project, tree, V(2), 'agent:nobody', { store, publicOverride: null });
    expect([(await ask()).status, store.puts]).toEqual([404, 0]);
    __clearVolumeTreesForTests();
    const before = fake.calls.length;
    const compiles = spyOn(compileAgent, 'resolveSelectedAgentConfigForSession');
    try {
      expect((await ask()).status).toBe(404);
      expect([fake.calls.length - before, compiles.mock.calls.length]).toEqual([0, 0]);
    } finally {
      compiles.mockRestore();
    }
  });

  test('an over-cap error of the file list answers 413, as the archive cap does', async () => {
    const w = await workspace('crv-bound-413', true);
    const tooLarge = spyOn(builder, 'rebuildVolumeArchive').mockRejectedValue(new ConfigArchiveTooLargeError(64, 128));
    try {
      expect((await serve(w.project, createHash('sha256').update('x').digest('hex'), V(2))).status).toBe(413);
    } finally {
      tooLarge.mockRestore();
    }
  });

  test('an archive the route found over the cap answers 413 again with no provider read', async () => {
    const w = await workspace('crv-bound-413-known', true);
    const treeId = createHash('sha256').update('over the cap').digest('hex');
    const overCap = spyOn(volumeRelease, 'buildVolumeArchive').mockRejectedValueOnce(new VolumeReleaseTooLargeError(V(2), 64, 128, 'archive'));
    try {
      expect((await serve(w.project, treeId, V(2))).status).toBe(413);
      __clearVolumeTreesForTests();
      const before = fake.calls.length;
      expect((await serve(w.project, treeId, V(2))).status).toBe(413);
      expect(fake.calls.length - before).toBe(0);
    } finally {
      overCap.mockRestore();
    }
  });
});

describe('over the archive cap', () => {
  test('no release: a named error, and a log line with the size', async () => {
    const w = await workspace('crv-cap', true);
    const warn = spyOn(logger, 'warn');
    try {
      const release = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true, archiveLimit: 64 });
      expect(release.release_id).toBeNull();
      expect(release.reason).toStartWith('VolumeReleaseTooLargeError: ');
      expect(store.puts).toBe(0);
      const line = warn.mock.calls.find(([message]) => String(message).includes('over the archive limit'));
      expect(line?.[1]).toMatchObject({ version: V(2), limit: 64 });
      expect((line?.[1] as { bytes: number }).bytes).toBeGreaterThan(64);
    } finally {
      warn.mockRestore();
    }
  });

  test('an over-cap version is read once: the next resolve answers from memory', async () => {
    const w = await workspace('crv-cap-once', true);
    const first = await buildConfigRelease(w.project, V(2), 'project', { store, archiveLimit: 64 });
    expect(first.reason).toStartWith('VolumeReleaseTooLargeError: ');
    __clearVolumeTreesForTests();
    const before = fake.calls.length;
    const second = await buildConfigRelease(w.project, V(2), 'project', { store, archiveLimit: 64 });
    expect(second.reason).toBe(first.reason);
    expect(fake.calls.length - before).toBe(0);
  });
});

describe('the tree memo', () => {
  const TINY = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`notes/n${i}.md`, `${i}\n`]));
  async function readsOfSecondRead(label: string): Promise<number> {
    const w = await workspace(label, true, { [V(3)]: { ...VERSION_1, ...TINY } });
    __clearVolumeTreesForTests();
    await readVolumeTree(w.project, V(3));
    const before = fake.calls.length;
    await readVolumeTree(w.project, V(3));
    return fake.calls.length - before;
  }

  test('a kept tree is not read again', async () => {
    expect(await readsOfSecondRead('crv-memo-kept')).toBe(0);
  });

  test('each file counts past its content: a tree of many tiny files over the budget is read again, not kept', async () => {
    // 9 files of under 1 KiB of content in all: within 8 KiB by content alone, over it at 1 KiB a file.
    __setVolumeTreeMemoBudgetForTests(8 * 1024);
    try {
      expect(await readsOfSecondRead('crv-memo-files')).toBeGreaterThan(0);
    } finally {
      __setVolumeTreeMemoBudgetForTests();
    }
  });
});

describe('convergence on a volume release', () => {
  test('the turn-end gate finds a box on the git release behind, and converges with no git call', async () => {
    const w = await workspace('crv-converge', true);
    const gitRelease = await buildConfigRelease(w.project, w.sha, 'project', { store, noCache: true });
    let converged = 0;
    const run = await counted(() =>
      convergeConfigIfBehind('session-1', {
        loadTarget: async () => ({}) as never,
        desiredReleaseId: async () => (await desired(w.project)).descriptor.release_id,
        runningReleaseId: () => gitRelease.release_id,
        probeRunningRelease: async () => undefined,
        converge: async () => {
          converged++;
          return 'converged';
        },
        now: () => 0,
      }),
    );
    expect(run.value.decision).toBe('converged');
    expect([converged, run.git]).toEqual([1, 0]);
    // The box on the volume release: current, nothing runs.
    const volumeRelease = (await desired(w.project)).descriptor.release_id;
    const again = await counted(() =>
      convergeConfigIfBehind('session-1', {
        loadTarget: async () => ({}) as never,
        desiredReleaseId: async () => (await desired(w.project)).descriptor.release_id,
        runningReleaseId: () => volumeRelease,
        probeRunningRelease: async () => undefined,
        converge: async () => 'converged',
        now: () => 0,
      }),
    );
    expect([again.value.decision, again.git]).toEqual(['current', 0]);
  });

  test('the ledger records the version id; a quarantined head falls back to the proven version, rebuilt from the volume', async () => {
    const w = await workspace('crv-ledger', true, { [V(1)]: VERSION_1 });
    const ledger = new MemoryConfigReleaseLedger();
    const first = (await desired(w.project, ledger, { recordAssignment: true })).descriptor;
    expect(ledger.assigned.map((row) => row.sourceCommit)).toEqual([V(1)]);
    await ledger.recordProof({ projectId: w.projectId, releaseId: first.release_id!, sessionId: 's1' });
    // A new head that fails in 3 sessions.
    fake.volumes.get(w.cv.volume.name)!.set(V(2), new Map(Object.entries(VERSION_2)));
    const { moveConfigVolumeHead } = await import('../projects/config-volume/rows');
    await moveConfigVolumeHead(w.projectId, V(1), V(2));
    const second = (await desired(w.project, ledger)).descriptor;
    for (const sessionId of ['s1', 's2', 's3']) await ledger.recordFailure({ projectId: w.projectId, releaseId: second.release_id!, sessionId, reason: 'broken' });
    const run = await counted(() => desired(w.project, ledger));
    expect(run.git).toBe(0);
    expect(run.value.quarantinedReleaseId).toBe(second.release_id);
    expect(run.value.descriptor.release_id).toBe(first.release_id);
    expect(run.value.descriptor.source_version).toBe(V(1));
    expect(run.value.fallbackReason).toContain(`version ${V(1)}`);
  });
});

describe('publish', () => {
  test('the head row names the version; the box env carries the stand-in, and the compile check passes', async () => {
    const w = await workspace('crv-publish', true);
    const ledger = new MemoryConfigReleaseLedger();
    const deps: NonNullable<Parameters<typeof publishConfigRelease>[3]> = {
      build: (p, commit) => buildConfigRelease(p, commit, 'project', { store }),
      roster: loadAgentRosterAtCommit,
      resolveTip: async () => {
        throw new Error('the tip is given');
      },
      store: () => store,
      ledger,
      now: () => new Date(),
      schedule: () => {},
    };
    const run = await counted(() => publishConfigRelease(w.project, 'main', V(2), deps));
    expect([run.value, run.git]).toEqual(['published', 0]);
    const head = (await readReleaseHead(w.projectId, 'main'))!;
    expect(head.sourceCommit).toBe(V(2));
    expect(head.configTreeId).toMatch(HEX64);
    expect(head.roster.defaultAgent).toBe('from-volume');
    expect(ledger.assigned.map((row) => row.sourceCommit)).toEqual([V(2)]);
    const descriptor = JSON.parse(store.objects.get(head.descriptorKey)!.toString());
    expect([descriptor.source_commit, descriptor.source_version]).toEqual([volumeSourceCommit(V(2)), V(2)]);

    const governance = toDescriptor(await buildConfigRelease(w.project, V(2), 'project', { store }), { repositoryAccess: true }).compiled_governance;
    const env = await configReleaseEnvForSession(
      { projectId: w.projectId, ref: 'main', agentName: null, tip: V(2), expectedGovernanceEtag: Promise.resolve(agentConfigEtag(governance)) },
      deps,
    );
    const decoded = JSON.parse(Buffer.from(env!, 'base64').toString());
    expect(decoded.release_id).toBe(head.releaseId);
    expect(decoded.source_commit).toBe(volumeSourceCommit(V(2)));
  });

  test('after a flag flip a head row of the other kind is not handed to a new box, and a publish is scheduled', async () => {
    // A volume tip publishes the served head (null), never the session's pin: the pin can be older than the head.
    for (const [label, flag, published, tip, scheduledTip] of [
      ['crv-flip-off', true, (w: { sha: string }) => V(2), (w: { sha: string }) => w.sha, (w: { sha: string }) => w.sha],
      ['crv-flip-on', false, (w: { sha: string }) => w.sha, () => V(2), () => null],
    ] as const) {
      const w = await workspace(label, flag);
      const scheduled: Array<string | null> = [];
      const deps: NonNullable<Parameters<typeof publishConfigRelease>[3]> = {
        build: (p, commit) => buildConfigRelease(p, commit, 'project', { store }),
        roster: loadAgentRosterAtCommit,
        resolveTip: async () => {
          throw new Error('the tip is given');
        },
        store: () => store,
        ledger: new MemoryConfigReleaseLedger(),
        now: () => new Date(),
        schedule: (_projectId, _ref, commit) => {
          scheduled.push(commit);
        },
      };
      expect(await publishConfigRelease(w.project, 'main', published(w), deps)).toBe('published');
      const env = await configReleaseEnvForSession({ projectId: w.projectId, ref: 'main', agentName: null, tip: tip(w) }, deps);
      expect([label, env]).toEqual([label, null]);
      expect(scheduled).toEqual([scheduledTip(w)]);
    }
  });

  test('a new box never boots the other config kind: the session pin or the served kind is checked against the head row', async () => {
    const publishDeps = (scheduled: Array<string | null>): NonNullable<Parameters<typeof publishConfigRelease>[3]> => ({
      build: (p, commit) => buildConfigRelease(p, commit, 'project', { store }),
      roster: loadAgentRosterAtCommit,
      resolveTip: async () => {
        throw new Error('the tip is given');
      },
      store: () => store,
      ledger: new MemoryConfigReleaseLedger(),
      now: () => new Date(),
      schedule: (_projectId, _ref, commit) => {
        scheduled.push(commit);
      },
    });
    // Flag on, the head row still names the git tip (published before the flip).
    const on = await workspace('crv-kind-on', true);
    const onScheduled: Array<string | null> = [];
    expect(await publishConfigRelease(on.project, 'main', on.sha, publishDeps(onScheduled))).toBe('published');
    // Session create: the pin is the tip. Re-provision: the served kind.
    for (const input of [{ tip: V(2) }, { tip: null, servedKind: 'volume' as const }]) {
      onScheduled.length = 0;
      expect(await configReleaseEnvForSession({ projectId: on.projectId, ref: 'main', agentName: null, ...input }, publishDeps(onScheduled))).toBeNull();
      expect(onScheduled).toEqual([null]);
    }
    // The same kind still serves the row (a control: the check above is the kind, not the store).
    onScheduled.length = 0;
    expect(await configReleaseEnvForSession({ projectId: on.projectId, ref: 'main', agentName: null, tip: null, servedKind: 'git' }, publishDeps(onScheduled))).not.toBeNull();

    // Flag off, the head row still names the volume version (published while it was on).
    const off = await workspace('crv-kind-off', false);
    const offScheduled: Array<string | null> = [];
    expect(await publishConfigRelease(off.project, 'main', V(2), publishDeps(offScheduled))).toBe('published');
    for (const input of [{ tip: off.sha }, { tip: null, servedKind: 'git' as const }]) {
      offScheduled.length = 0;
      expect(await configReleaseEnvForSession({ projectId: off.projectId, ref: 'main', agentName: null, ...input }, publishDeps(offScheduled))).toBeNull();
      expect(offScheduled).toEqual([input.tip]);
    }
  });

  test('the env build passes the session pin at create, and the kind the workspace is served from on a re-provision', async () => {
    const calls: Array<{ tip: string | null; servedKind?: string }> = [];
    const spy = spyOn(publishModule, 'configReleaseEnvForSession').mockImplementation(async (input) => {
      calls.push({ tip: input.tip, ...(input.servedKind ? { servedKind: input.servedKind } : {}) });
      return null;
    });
    try {
      for (const flag of [true, false]) {
        const w = await workspace(`crv-env-kind-${flag}`, flag);
        const row = await rowOf(w.projectId);
        const sessionId = await seedSession({ project_id: w.projectId, account_id: row.accountId }, crypto.randomUUID());
        const build = (configPin: string | null) =>
          envBuild.buildSessionSandboxEnvVars({
            accountId: row.accountId, projectId: w.projectId, sessionId, userId: crypto.randomUUID(),
            repoUrl: row.repoUrl!, baseRef: row.defaultBranch, agentName: flag ? 'from-volume' : 'from-git',
            defaultBranch: row.defaultBranch, manifestPath: row.manifestPath ?? 'kortix.yaml', projectMetadata: row.metadata, configPin,
          });
        calls.length = 0;
        if (flag) await build(V(1));
        await build(null);
        expect([flag, calls]).toEqual([flag, flag ? [{ tip: V(1) }, { tip: null, servedKind: 'volume' }] : [{ tip: null, servedKind: 'git' }]]);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the new-version function', () => {
  async function session(projectId: string, accountId: string, baseRef: string, status: 'running' | 'stopped', sandbox: 'active' | 'stopped') {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: `session/${sessionId}`, createdBy: crypto.randomUUID(), baseRef, status });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId, projectId, externalId: `ext-${sessionId}`, status: sandbox });
    return sessionId;
  }

  test('invalidates, publishes the version, converges every running session of the project, and re-applies the network', async () => {
    const w = await workspace('crv-notify', true);
    const accountId = (await rowOf(w.projectId)).accountId;
    const onMain = await session(w.projectId, accountId, 'main', 'running', 'active');
    const onFeature = await session(w.projectId, accountId, 'feature', 'running', 'active');
    const onRelease = await session(w.projectId, accountId, 'release', 'running', 'active');
    await session(w.projectId, accountId, 'main', 'stopped', 'stopped');
    expect((await listRunningSessionsOfProject(w.projectId, 50)).sort()).toEqual([onMain, onFeature, onRelease].sort());

    const invalidate = spyOn(turnStart, 'invalidateDesiredRelease');
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation(() => {});
    const converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
    const network = spyOn(networkApply, 'scheduleProjectNetworkApply').mockImplementation(() => {});
    try {
      const run = await counted(async () => {
        notifyConfigVersionSaved(w.projectId, V(2), 'config-version');
        for (let i = 0; i < 200 && (network.mock.calls.length === 0 || converge.mock.calls.length < 3); i++) await new Promise((r) => setTimeout(r, 0));
      });
      expect(invalidate.mock.calls).toEqual([[w.projectId]]);
      // The served head, read after the publish takes its time (`commit` null), and no git config summary.
      expect(publish.mock.calls).toEqual([[w.projectId, 'main', null, undefined, { configSummary: false }]]);
      expect(converge.mock.calls.map(([sessionId]) => sessionId).sort()).toEqual([onMain, onFeature, onRelease].sort());
      expect(network.mock.calls).toEqual([[w.projectId, 'main', 'config-version']]);
      expect(run.git).toBe(0);
    } finally {
      invalidate.mockRestore();
      publish.mockRestore();
      converge.mockRestore();
      network.mockRestore();
    }
  });

  test('publishes only the served head: flag off writes no row, and an older version after a newer one keeps the newer', async () => {
    const publishDeps: NonNullable<Parameters<typeof publishConfigRelease>[3]> = {
      build: (p, commit) => buildConfigRelease(p, commit, 'project', { store }),
      roster: loadAgentRosterAtCommit,
      // The publish reads the served head itself (`commit` null).
      resolveTip: (p, ref) => publishModule.resolvePublishTip(p, ref),
      store: () => store,
      ledger: new MemoryConfigReleaseLedger(),
      now: () => new Date(),
      schedule: () => {},
    };
    const publishes: Promise<unknown>[] = [];
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation((projectId, ref, commit) => {
      publishes.push(rowOf(projectId).then((row) => publishConfigRelease(gitProject(row), ref, commit ?? null, publishDeps)));
    });
    const converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
    const network = spyOn(networkApply, 'scheduleProjectNetworkApply').mockImplementation(() => {});
    const settle = async () => {
      for (let i = 0; i < 200 && network.mock.calls.length < 1; i++) await new Promise((r) => setTimeout(r, 0));
      await Promise.all(publishes);
    };
    try {
      const off = await workspace('crv-notify-off', false);
      notifyConfigVersionSaved(off.projectId, V(2), 'config-version');
      await settle();
      expect(publish.mock.calls).toEqual([]);
      expect(await readReleaseHead(off.projectId, 'main')).toBeNull();

      network.mockClear();
      const on = await workspace('crv-notify-order', true, { [V(1)]: VERSION_1, [V(2)]: VERSION_2, [V(3)]: VERSION_1 });
      notifyConfigVersionSaved(on.projectId, V(3), 'config-version');
      await settle();
      network.mockClear();
      notifyConfigVersionSaved(on.projectId, V(2), 'config-version');
      await settle();
      expect(publish.mock.calls.map(([, , commit]) => commit)).toEqual([null, null]);
      expect((await readReleaseHead(on.projectId, 'main'))!.sourceCommit).toBe(V(3));
    } finally {
      publish.mockRestore();
      converge.mockRestore();
      network.mockRestore();
    }
  });

  test('a project that does not exist: nothing published, no throw', async () => {
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation(() => {});
    try {
      expect(() => notifyConfigVersionSaved(crypto.randomUUID(), V(2), 'config-version')).not.toThrow();
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(publish.mock.calls).toEqual([]);
    } finally {
      publish.mockRestore();
    }
  });
});


describe('P3.6 follow-up: a volume build reads only what it ships', () => {
  const serve = (project: ReturnType<typeof gitProject>, treeId: string, version: string, variant: Parameters<typeof serveVolumeArchive>[3] = null) =>
    serveVolumeArchive(project, treeId, version, variant, { store, publicOverride: null });
  const someTree = (seed: string) => createHash('sha256').update(seed).digest('hex');
  const contentReads = (from: number) => fake.reads.slice(from).filter((read) => read.route === 'content').map((read) => read.path.replace(/^\//, ''));

  test('an agent the version does not declare is refused before any file of the version is read', async () => {
    const w = await workspace('crv-d1-compile-first', true);
    // No tree is kept: every read of the version would be a full read.
    __setVolumeTreeMemoBudgetForTests(1);
    try {
      for (const name of ['nobody-1', 'nobody-2']) {
        const from = fake.reads.length;
        expect((await serve(w.project, someTree(name), V(2), `agent:${name}`)).status).toBe(404);
        const read = contentReads(from);
        // The governance compile reads the manifest; no file the release would ship is read.
        for (const path of ['assets/logo.bin', 'tools/run.sh', 'AGENTS.md']) expect([name, path, read.includes(path)]).toEqual([name, path, false]);
      }
    } finally {
      __setVolumeTreeMemoBudgetForTests();
    }
  });

  test('a version the provider does not hold (commit_not_found) is remembered: the second request reads nothing', async () => {
    const w = await workspace('crv-d1-unknown', true);
    expect((await serve(w.project, someTree('unknown'), V(9))).status).toBe(404);
    const before = fake.calls.length;
    expect((await serve(w.project, someTree('unknown'), V(9))).status).toBe(404);
    expect(fake.calls.length - before).toBe(0);
  });

  test('a transient answer is never remembered: index_pending, then valid, serves 200 on the second request', async () => {
    const w = await workspace('crv-d1-transient', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    // The read retries `index_pending` 5 times with waits: the waits take no time here.
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
    try {
      fake.inject(/^list /, 409, 'index_pending', 6);
      await expect(serve(w.project, treeId, V(2))).rejects.toThrow();
      expect(volumeOutcomeOf(w.projectId, V(2), 'project')).toBeUndefined();
      expect((await serve(w.project, treeId, V(2))).status).toBe(200);
      // A read point the provider no longer keeps is no answer about the version either: 404 now, not remembered.
      store = new MemoryConfigArchiveStore();
      __clearVolumeTreesForTests();
      fake.inject(/^list /, 410, 'read_point_gone', 1);
      expect((await serve(w.project, treeId, V(2))).status).toBe(404);
      expect((await serve(w.project, treeId, V(2))).status).toBe(200);
    } finally {
      sleep.mockRestore();
    }
  });

  test('an agent build reads only the files it ships: a version over the whole-volume cap still gives the agent a release', async () => {
    const version = {
      'kortix.yaml': [
        'default_agent: helper',
        'tools:',
        '  lookup: tools/lookup.ts',
        'skills:',
        '  demo: skills/demo',
        'agents:',
        '  helper:',
        '    primary: true',
        '    description: helper',
        '    prompt: You help.',
        '    tools: all',
        '    skills: all',
        '',
      ].join('\n'),
      'tools/lookup.ts': "import { x } from './lib/x'\nexport default { description: 'l', parameters: { type: 'object' }, execute: () => x }\n",
      'tools/lib/x.ts': 'export const x = 1\n',
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo.\n---\nSee [ref](../../shared/ref.md).\n',
      'shared/ref.md': 'More.\n',
      'AGENTS.md': '# Rules\n',
      'notes/unrelated.md': 'not shipped\n',
      // Over the 128 MiB listing cap of a whole version on its own: never read.
      'assets/huge.bin': new Uint8Array(MAX_CONFIG_TAR_BYTES + 1),
    };
    const w = await workspace('crv-c3-agent', true, { [V(1)]: version });
    const whole = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
    expect(whole.release_id).toBeNull();
    expect(whole.reason).toStartWith('VolumeReleaseTooLargeError: ');
    // The first build compiles the governance; the second finds it compiled, so it reads only files.
    const first = await buildConfigRelease(w.project, V(1), 'agent:helper', { store, noCache: true });
    expect(first.release_id).toMatch(HEX64);
    const selected = first.files!.map(([path]) => path);
    expect(selected).toEqual(['AGENTS.md', 'shared/ref.md', 'skills/demo/SKILL.md', 'tools/lib/x.ts', 'tools/lookup.ts']);
    __clearConfigReleaseCachesForTests();
    const from = fake.reads.length;
    const second = await buildConfigRelease(w.project, V(1), 'agent:helper', { store: new MemoryConfigArchiveStore(), noCache: true });
    expect(second.release_id).toBe(first.release_id);
    expect(contentReads(from).sort()).toEqual(selected);
    // The archive holds exactly the selected files, with their bytes and blob ids.
    const members = await archiveMembers(store.objects.get(configArchiveKey(w.projectId, first.config_tree_id!))!);
    expect([...members.keys()].sort()).toEqual(selected);
    for (const [path, , blob] of first.files!) expect(volumeBlobId(members.get(path)!.bytes)).toBe(blob);
  });

  test('a list that stops on its budget is no release with the too-large reason: the build does not throw', async () => {
    const w = await workspace('crv-list-budget', true);
    const budget = spyOn(releaseTree, 'agentReleaseFilesFrom').mockRejectedValueOnce(new ConfigArchiveTooLargeError(MAX_CONFIG_TAR_BYTES));
    try {
      const release = await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
      expect(release.release_id).toBeNull();
      expect(release.reason).toStartWith('VolumeReleaseTooLargeError: ');
    } finally {
      budget.mockRestore();
    }
  });

  test('a wall-time stop is a busy build, not "too large": deferred, 503 at the route, and never remembered', async () => {
    const w = await workspace('crv-d2-time', true);
    const slow = spyOn(releaseTree, 'agentReleaseFilesFrom').mockRejectedValueOnce(new ConfigListTimeoutError());
    try {
      const release = await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
      expect([release.release_id, release.deferred]).toEqual([null, true]);
      expect(volumeOutcomeOf(w.projectId, V(2), 'agent:from-volume')?.tooLarge).toBeUndefined();
      const next = await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
      expect(next.release_id).toMatch(HEX64);
      slow.mockRejectedValueOnce(new ConfigListTimeoutError());
      __clearConfigReleaseCachesForTests();
      const busy = await serve(w.project, next.config_tree_id!, V(2), 'agent:from-volume');
      expect([busy.status, await busy.json()]).toEqual([503, { error: new ConfigListTimeoutError().message }]);
      expect((await serve(w.project, next.config_tree_id!, V(2), 'agent:from-volume')).status).toBe(200);
    } finally {
      slow.mockRestore();
    }
  });

  test('an empty project variant does not answer "repository access withheld"', async () => {
    const w = await workspace('crv-c8-empty', true);
    const empty = spyOn(volumeRelease, 'readVolumeTree').mockResolvedValueOnce({ version: V(2), files: new Map() });
    try {
      const release = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
      expect(release.reason).not.toBe('repository access withheld');
    } finally {
      empty.mockRestore();
    }
  });
});

describe('P3.6 follow-up: the served head and the publish order', () => {
  test('a late publish for an older version leaves the row on the newer one (an injected clock)', async () => {
    const w = await workspace('crv-d4-late', true);
    let clock = 0;
    const deps: NonNullable<Parameters<typeof publishConfigRelease>[3]> = {
      build: (p, commit) => buildConfigRelease(p, commit, 'project', { store }),
      roster: loadAgentRosterAtCommit,
      resolveTip: (p, ref) => publishModule.resolvePublishTip(p, ref),
      store: () => store,
      ledger: new MemoryConfigReleaseLedger(),
      now: () => new Date(clock),
      schedule: () => {},
    };
    const held: Array<() => Promise<unknown>> = [];
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation((projectId, ref, commit) => {
      held.push(() => rowOf(projectId).then((row) => publishConfigRelease(gitProject(row), ref, commit ?? null, deps)));
    });
    const converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
    const network = spyOn(networkApply, 'scheduleProjectNetworkApply').mockImplementation(() => {});
    const settle = async (calls: number) => {
      for (let i = 0; i < 200 && network.mock.calls.length < calls; i++) await new Promise((r) => setTimeout(r, 0));
    };
    try {
      // A slow process checks that V(2) is the head, then waits.
      notifyConfigVersionSaved(w.projectId, V(2), 'config-version');
      await settle(1);
      // V(3) is saved and published first.
      fake.volumes.get(w.cv.volume.name)!.set(V(3), new Map(Object.entries(VERSION_1)));
      await moveConfigVolumeHead(w.projectId, V(2), V(3));
      notifyConfigVersionSaved(w.projectId, V(3), 'config-version');
      await settle(2);
      expect(held.length).toBe(2);
      clock = 200;
      await held[1]!();
      expect((await readReleaseHead(w.projectId, 'main'))!.sourceCommit).toBe(V(3));
      // The slow process publishes last, at a later time.
      clock = 300;
      await held[0]!();
      expect((await readReleaseHead(w.projectId, 'main'))!.sourceCommit).toBe(V(3));
    } finally {
      publish.mockRestore();
      converge.mockRestore();
      network.mockRestore();
    }
  });

  test('a failing head read is that failure, not a 409 "base ref could not be resolved"', async () => {
    const w = await workspace('crv-c9', true);
    const failure = new Error('the database is down');
    const run = resolveDesiredRelease(
      { project: w.project, baseRef: 'main', sessionAgent: null, repositoryAccess: true, format: CONFIG_RELEASE_FORMAT_V3, recordAssignment: false },
      {
        ledger: new MemoryConfigReleaseLedger(),
        build: (p, commit, variant) => buildConfigRelease(p, commit, variant, { store }),
        resolveBase: commits.resolveCommitSha,
        readBase: commits.readMirrorCommitSha,
        checkBase: commits.resolveCommitSha,
        loadRoster: loadAgentRosterAtCommit,
        volumeHead: async () => {
          throw failure;
        },
      },
    );
    await expect(run).rejects.toBe(failure);
  });

  test('the write refusal and the release path agree on whether the workspace is served from its volume', async () => {
    const cases: Array<[string, boolean, string | null | 'no volume']> = [
      ['flag off', false, V(2)],
      ['flag on, no volume', true, 'no volume'],
      ['flag on, a head', true, V(2)],
      ['flag on, an invalid head row', true, 'not-a-version'],
    ];
    for (const [label, flag, head] of cases) {
      const w = await workspace(`crv-one-rule-${label.replace(/[^a-z]/g, '')}`, flag);
      if (head === 'no volume') await db.delete(configVolumes).where(eq(configVolumes.projectId, w.projectId));
      else await db.update(configVolumes).set({ headVersionId: head }).where(eq(configVolumes.projectId, w.projectId));
      const row = await rowOf(w.projectId);
      const refused = (await volumeServedWriteRule(row, row.defaultBranch)) !== null;
      // The release path: the tip a publish resolves, and the tip the descriptor route resolves.
      const published = await publishModule.resolvePublishTip(w.project, 'main');
      const released = (await desired(w.project)).baseSha;
      const fromVolume = label === 'flag on, a head';
      const expected = fromVolume ? V(2) : w.sha;
      expect([label, refused, published, released]).toEqual([label, fromVolume, expected, expected]);
    }
  });
});

describe('P3.6 follow-up: the volume build slots', () => {
  test('with 2 slots, project P running, P second build and R waiting: a freed slot starts R, not P', async () => {
    const started: string[] = [];
    const held = new Map<string, () => void>();
    const run = (projectId: string, label: string) =>
      withVolumeBuildSlot(projectId, () => {
        started.push(label);
        return new Promise<void>((resolve) => held.set(label, resolve));
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      // P was served before R: by the fair share alone, P's next build would go first.
      const runs = [run('pump-p', 'P1'), run('pump-r', 'R0')];
      await settle();
      held.get('R0')!();
      await settle();
      runs.push(run('pump-q', 'Q1'));
      await settle();
      expect(started).toEqual(['P1', 'R0', 'Q1']);
      runs.push(run('pump-p', 'P2'), run('pump-r', 'R1'));
      await settle();
      held.get('Q1')!();
      await settle();
      expect(started).toEqual(['P1', 'R0', 'Q1', 'R1']);
      held.get('P1')!();
      await settle();
      expect(started).toEqual(['P1', 'R0', 'Q1', 'R1', 'P2']);
      held.get('R1')!();
      held.get('P2')!();
      await Promise.all(runs);
    } finally {
      for (const release of held.values()) release();
    }
  });
});
