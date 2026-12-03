/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a local
 * upstream): publishing and converging config releases built from config
 * volume versions (Config Volume Plan P3.6).
 *
 * - Convergence on a volume release makes no git call; the ledger records the
 *   version id, and the fallback rebuilds from the volume.
 * - Publish: the `config_release_heads` row names the version; the box env
 *   carries the stand-in `source_commit`; a new box never boots the other
 *   config kind.
 * - The new-version function invalidates, publishes the served head,
 *   converges every running session of the project, and re-applies the network.
 * - A late publish never writes an older tip over a newer row.
 * - One rule decides "served from the volume" for writes and releases.
 */
import { describe, expect, spyOn, test } from 'bun:test';

const { V, VERSION_1, VERSION_2, HEX64, fake, store, rowOf, gitProject, workspace, counted, desired, publishDeps, useVolumeReleaseFixture } = await import('./helpers/config-release-volume');
const { eq } = await import('drizzle-orm');
const { projectSessions, sessionSandboxes, configVolumes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const commits = await import('../projects/git/commits');
const { buildConfigRelease, toDescriptor, CONFIG_RELEASE_FORMAT_V3 } = await import('../config-releases/builder');
const { volumeServedWriteRule } = await import('../projects/lib/config-volume-head');
const { volumeSourceCommit } = await import('../config-releases/volume-release');
const { resolveDesiredRelease } = await import('../config-releases/desired');
const { configReleaseEnvForSession, publishConfigRelease, readReleaseHead } = await import('../config-releases/publish');
const publishModule = await import('../config-releases/publish');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const { agentConfigEtag } = await import('../projects/lib/compile-agent-config');
const { convergeConfigIfBehind } = await import('../projects/lib/turn-start-convergence');
const turnStart = await import('../projects/lib/turn-start-convergence');
const convergence = await import('../projects/lib/session-config-convergence');
const networkApply = await import('../projects/lib/session-network-apply');
const { notifyConfigVersionSaved, listRunningSessionsOfProject } = await import('../projects/lib/config-convergence-triggers');
const envBuild = await import('../projects/lib/session-sandbox-env-build');
const { seedSession } = await import('./helpers/integration-fixtures');
const { moveConfigVolumeHead } = await import('../projects/config-volume/rows');

useVolumeReleaseFixture('integration-config-release-volume-publish');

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
