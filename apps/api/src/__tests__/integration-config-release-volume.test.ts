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
 *   session of the project, and re-applies the network policy.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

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
const { buildConfigRelease, toDescriptor, configReleaseId, __clearConfigReleaseCachesForTests, CONFIG_RELEASE_FORMAT_V3, treeJobs } = builder;
const {
  servedVolumeHead,
  __clearVolumeTreesForTests,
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
const { convergeConfigIfBehind } = await import('../projects/lib/turn-start-convergence');
const turnStart = await import('../projects/lib/turn-start-convergence');
const convergence = await import('../projects/lib/session-config-convergence');
const networkApply = await import('../projects/lib/session-network-apply');
const { notifyConfigVersionSaved, listRunningSessionsOfProject } = await import('../projects/lib/config-convergence-triggers');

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
    expect(buildVolumeArchive(V(2), [...items].reverse()).equals(buildVolumeArchive(V(2), items))).toBe(true);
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
      expect(publish.mock.calls).toEqual([[w.projectId, 'main', V(2)]]);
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

