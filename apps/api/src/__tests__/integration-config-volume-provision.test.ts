/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`,
 * the managed git backend stubbed at its registry): `POST
 * /v1/projects/provision` on a server with no managed git backend (Config
 * Volume Plan P7.4).
 *
 * - No backend, config volumes the default (`KORTIX_CONFIG_VOLUMES=on`): 201.
 *   The workspace has no repository (`repo_url` empty, no
 *   `project_git_connections` row) and one new config volume. Its head is the
 *   starter's config files as one version, saved by `Kortix` with the
 *   starter's message. The version's config release publishes, so a first
 *   session boots from it. Its config reads and saves through the config
 *   routes, also after the switch is unset (the create stored the choice). A
 *   retry with the same `idempotency_key` answers 409 `provision_in_flight`
 *   while the first create runs, and the first workspace after it.
 * - A Platinum without the P2.3 contract (production until Platinum PR #4027
 *   ships: no `base_id` echo, no removes count) creates the workspace too:
 *   the starter save names no base.
 * - Platinum fails during the create: no project is left. An outage answers
 *   503 `config_volume_unavailable` and a retry creates the workspace; the
 *   volume count of the Platinum plan answers 403 `quota_exceeded` with its
 *   numbers; a save Platinum refuses answers 502 `config_volume_seed_failed`
 *   (on the wire 503 with `x-kortix-upstream-status: 502`, as every 502) and
 *   the volume's deletion is queued.
 * - The deletion queue: a create retried with the same workspace id (Set up
 *   of a project-less workspace) opens the volume its rollback queued, and
 *   the drain keeps that volume. When the row that holds a volume is deleted
 *   while the drain checks it, the drain waits for the delete, then deletes
 *   the volume.
 * - No backend, config volumes not the default (the switch unset) or killed
 *   (`off`), a request that asks for git (`seed_starter: false`, a named
 *   `provider`), or an eval trial's workspace (it commits its task files with
 *   git): the same 503 as before, no project and no volume.
 * - A configured backend, config volumes on: the repository path as before (a
 *   repository with the seed pushed, a connection row) and no config volume.
 *
 * Platinum answers as production does: a version names no author and no
 * message (`dropAttribution`), so the version list reads them from the path
 * index the create writes.
 *
 * Synthetic names and `@example.test` only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The managed git backend, configured or not per test. The configured one
// creates its repository as a local bare repository, so the seed push and its
// check run real git and never leave the machine.
const actualBackends = await import('../projects/git-backends');
let backendConfigured = false;
let nextRepo = '';
const stubBackend = {
  id: 'github',
  isConfigured: async () => backendConfigured,
  createRepo: async (input: { slug: string; defaultBranch: string }) => ({
    provider: 'github',
    upstreamUrl: nextRepo,
    externalRepoId: 'synthetic-repo-1',
    repoOwner: 'example-org',
    repoName: input.slug,
    installationId: null,
    credentialRef: null,
    defaultBranch: input.defaultBranch,
    initialToken: 'synthetic-push-token',
  }),
  deleteRepo: async () => {},
  buildUpstream: (ref: { upstreamUrl: string }) => ({ url: ref.upstreamUrl, headers: {} }),
};
mock.module('../projects/git-backends', () => ({
  ...actualBackends,
  getBackend: () => stubBackend,
  getDefaultManagedBackend: () => stubBackend,
  githubBackend: stubBackend,
}));
// The template prebuild after a repository seed asks the sandbox providers in
// the background; nothing here reads it.
const actualBuilder = await import('../snapshots/builder');
mock.module('../snapshots/builder', () => ({ ...actualBuilder, kickProjectTemplatePrebuilds: () => {} }));
// The background publish writes its archive here, not to an object store.
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');
const archive = new MemoryConfigArchiveStore();
const actualStore = await import('../config-releases/store');
mock.module('../config-releases/store', () => ({ ...actualStore, getConfigArchiveStore: () => archive }));

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, configVolumes, platinumVolumeDeletions, projectGitConnections, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { seedAccount } = await import('./helpers/integration-fixtures');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { buildProjectSeedFiles, defaultAgentFromSeedFiles } = await import('../projects/seed-files');
const { DEFAULT_STARTER_TEMPLATE_ID } = await import('../projects/starter');
const { readReleaseHead } = await import('../config-releases/publish');
const { runProvision } = await import('../projects/provision-core');
const { drainVolumeDeletions } = await import('../worker/jobs/drive');

const NOT_CONFIGURED = { error: 'Managed git provider "github" is not configured on this server' };
/** The starter files that are no config path: they stay out of the config volume. */
const NOT_CONFIG = ['.gitignore', 'README.md', 'memory/MEMORY.md'];
const STARTER_AUTHOR = { kind: 'system', id: 'starter', label: 'Kortix' };

const fake = fakePlatinum();
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES };
const root = mkdtempSync(join(tmpdir(), 'kortix-config-volume-provision-'));
const previousCacheDir = process.env.KORTIX_GIT_CACHE_DIR;
let seq = 0;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-provision');
  fake.install();
  fake.opensByName = true;
  fake.dropAttribution = true;
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
});
afterAll(() => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  fake.uninstall();
  if (previousCacheDir === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = previousCacheDir;
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  backendConfigured = false;
  config.KORTIX_CONFIG_VOLUMES = 'on';
});

/** A new account with one owner, and the owner's API key. */
async function owner(): Promise<{ accountId: string; userId: string; secret: string }> {
  const label = `cv-provision-${++seq}`;
  const accountId = await seedAccount(label);
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`${label}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId, accountId, accountRole: 'owner' }]);
  const { secretKey } = await createAccountToken({ accountId, userId, name: label });
  return { accountId, userId, secret: secretKey };
}

async function call(secret: string, method: 'GET' | 'POST', path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : null) as any,
    retryAfter: res.headers.get('retry-after'),
    upstreamStatus: res.headers.get('x-kortix-upstream-status'),
  };
}

const provision = async (secret: string, body: Record<string, unknown>) => {
  const { status, body: answer } = await call(secret, 'POST', '/v1/projects/provision', body);
  return { status, body: answer };
};

const projectsOf = (accountId: string) =>
  db.select({ projectId: projects.projectId, repoUrl: projects.repoUrl }).from(projects).where(eq(projects.accountId, accountId));

const volumeOf = async (projectId: string) =>
  (await db.select().from(configVolumes).where(eq(configVolumes.projectId, projectId)).limit(1))[0] ?? null;

const connectionOf = async (projectId: string) =>
  (await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, projectId)).limit(1))[0] ?? null;

const queuedDeletionOf = (volumeId: string) => db.select().from(platinumVolumeDeletions).where(eq(platinumVolumeDeletions.volumeName, volumeId));

/** One pass of the volume deletion drain; answers the volumes it deleted. Platinum answers each DELETE 204 (`missing_ok=true`). */
async function drainDeletions(): Promise<string[]> {
  const faked = globalThis.fetch;
  const deleted: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const volume = /^\/v1\/volumes\/([^/]+)$/.exec(url.pathname)?.[1];
    if ((init?.method ?? 'GET').toUpperCase() === 'DELETE' && volume) {
      deleted.push(decodeURIComponent(volume));
      return new Response(null, { status: 204 });
    }
    return faked(input, init);
  }) as typeof fetch;
  try {
    await drainVolumeDeletions();
  } finally {
    globalThis.fetch = faked;
  }
  return deleted;
}

/** `read` once it answers non-null: a background publish. Polls every 10 ms, at most 5 s. */
async function eventually<T>(read: () => Promise<T | null>): Promise<T | null> {
  for (let i = 0; i < 500; i++) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

describe('no managed git backend, config volumes the default', () => {
  test('201: a workspace with no repository whose config volume head is the starter config, saved by Kortix', async () => {
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const created = await provision(o.secret, { name: 'Volume only', seed_starter: true });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Volume only', repo_url: '', push_token: null, git_username: null, repo_id: null, seeded: true });
    const projectId: string = created.body.project_id;
    expect((await projectsOf(o.accountId)).map((p) => p.projectId)).toEqual([projectId]);
    expect(await connectionOf(projectId)).toBeNull();

    // One new volume; its head holds every starter file that is a config path, byte for byte.
    expect(fake.volumes.size).toBe(volumesBefore + 1);
    const row = await volumeOf(projectId);
    expect(row?.headVersionId).toMatch(/^vc_/);
    const head = fake.volumes.get(row!.volumeId)!.get(row!.headVersionId!)!;
    const starter = await buildProjectSeedFiles({ projectName: 'Volume only', repoFullName: `volume-only-${projectId}`, template: DEFAULT_STARTER_TEMPLATE_ID });
    const expected = starter.files.filter((f) => !NOT_CONFIG.includes(f.path));
    expect(expected.length).toBeGreaterThan(3);
    expect([...head.keys()].sort()).toEqual(expected.map((f) => f.path).sort());
    const manifest = expected.find((f) => f.path === 'kortix.yaml')!;
    expect(Buffer.from(head.get('kortix.yaml') as Uint8Array).toString('utf8')).toBe(manifest.content);

    // The row records the seed, the stored flag choice and the starter's default agent (what sessions read).
    const [stored] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
    const metadata = stored!.metadata as Record<string, any>;
    expect(metadata.git).toEqual({ seed: expect.objectContaining({ seeded: true, expected: true, reason: 'seeded' }) });
    expect(metadata.experimental).toMatchObject({ config_volume: true });
    expect(metadata.default_agent).toBeTruthy();
    expect(metadata.default_agent).toBe(defaultAgentFromSeedFiles(starter.files, 'kortix.yaml'));

    // The version list names the author and the message (from the path index: Platinum stores neither).
    const versions = await call(o.secret, 'GET', `/v1/projects/${projectId}/config/versions`);
    expect(versions.status).toBe(200);
    expect(versions.body.head).toBe(row!.headVersionId);
    expect(versions.body.versions[0]).toMatchObject({
      id: row!.headVersionId,
      author: STARTER_AUTHOR,
      message: `Create the workspace from the ${DEFAULT_STARTER_TEMPLATE_ID} starter`,
    });

    // The version's config release publishes in the background: a first session boots from it.
    expect((await eventually(() => readReleaseHead(projectId, 'main')))?.sourceCommit).toBe(row!.headVersionId!);
  });

  test('a Platinum without the P2.3 contract (production today) creates the workspace: the starter save names no base', async () => {
    const o = await owner();
    fake.legacy.noBaseEcho = true;
    fake.legacy.noRemovesCount = true;
    let created: Awaited<ReturnType<typeof provision>>;
    try {
      created = await provision(o.secret, { name: 'Production Platinum', starter_template: 'minimal' });
    } finally {
      fake.legacy.noBaseEcho = false;
      fake.legacy.noRemovesCount = false;
    }
    expect(created.status).toBe(201);
    const row = await volumeOf(created.body.project_id);
    expect([...fake.volumes.get(row!.volumeId)!.get(row!.headVersionId!)!.keys()]).toContain('kortix.yaml');
    expect(fake.writes.filter((w) => w.op === 'plan').at(-1)).not.toHaveProperty('base_id');
  });

  test('the new workspace reads and saves its config through the config volume routes', async () => {
    const o = await owner();
    const created = await provision(o.secret, { name: 'Volume edit', starter_template: 'minimal' });
    expect(created.status).toBe(201);
    const projectId: string = created.body.project_id;
    const head = (await volumeOf(projectId))!.headVersionId!;

    const read = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    expect(read.status).toBe(200);
    expect(read.body.ref).toBe('main');

    const change = await call(o.secret, 'POST', `/v1/projects/${projectId}/config/changes`, {
      files: [{ path: 'agents/worker.md', content: `${read.body.content}Write short answers.\n` }],
      removes: [],
      base: head,
      message: 'Ask for short answers',
    });
    expect(change.status).toBe(200);
    expect(change.body).toMatchObject({ status: 'applied', version: { message: 'Ask for short answers' } });
    expect(change.body.version.id).not.toBe(head);
    expect((await volumeOf(projectId))!.headVersionId).toBe(change.body.version.id);
    const after = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    expect(after.body.content).toBe(`${read.body.content}Write short answers.\n`);

    // Unset, the switch no longer defaults new workspaces to config volumes; this one has no other config.
    config.KORTIX_CONFIG_VOLUMES = '';
    const unset = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    expect(unset.status).toBe(200);
    expect(unset.body.content).toBe(`${read.body.content}Write short answers.\n`);
  });

  test('a retry with the same idempotency_key answers the first workspace and makes no second volume', async () => {
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const first = await provision(o.secret, { name: 'Keyed', idempotency_key: 'synthetic-create-1' });
    expect(first.status).toBe(201);
    const again = await provision(o.secret, { name: 'Keyed', idempotency_key: 'synthetic-create-1' });
    expect(again.status).toBe(201);
    // The replay reads the caller's role from its grant: the create made the caller the workspace's manager.
    expect(again.body).toMatchObject({ project_id: first.body.project_id, repo_url: '', push_token: null, repo_id: null, seeded: true, project_role: 'manager' });
    expect(fake.volumes.size).toBe(volumesBefore + 1);
  });

  test('a retry while the first create still runs: 409 provision_in_flight; the first then answers 201', async () => {
    const o = await owner();
    // Hold every volume open: the first create waits after its INSERT.
    const gate = fake.gate(/^other \/$/);
    const first = provision(o.secret, { name: 'Slow', idempotency_key: 'synthetic-create-2' });
    try {
      expect(await eventually(async () => ((await projectsOf(o.accountId)).length === 1 ? true : null))).toBe(true);
      expect(await provision(o.secret, { name: 'Slow', idempotency_key: 'synthetic-create-2' })).toEqual({
        status: 409,
        body: { error: 'Another provision with this idempotency_key is in flight', code: 'provision_in_flight' },
      });
    } finally {
      gate.release();
    }
    const done = await first;
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ repo_url: '', seeded: true });
  });

  test('Platinum down: 503 config_volume_unavailable with Retry-After and no project; the retry creates the workspace', async () => {
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    // Every volume call fails: the open of the new volume first.
    fake.inject(/^other \/$/, 503, 'unavailable', 100);
    const down = await call(o.secret, 'POST', '/v1/projects/provision', { name: 'Outage' });
    fake.clearFaults();
    expect(down).toEqual({
      status: 503,
      body: { error: 'The config volume is temporarily unavailable. Try again.', code: 'config_volume_unavailable' },
      retryAfter: '10',
      upstreamStatus: null,
    });
    expect(await projectsOf(o.accountId)).toEqual([]);
    expect(fake.volumes.size).toBe(volumesBefore);

    const retry = await provision(o.secret, { name: 'Outage' });
    expect(retry.status).toBe(201);
    expect(await volumeOf(retry.body.project_id)).not.toBeNull();
  });

  test('the Platinum plan holds its most volumes: 403 quota_exceeded with the numbers, no project, no volume', async () => {
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const faked = globalThis.fetch;
    // Platinum's refusal of one volume more than the plan allows, on the open of
    // the new volume (`assertCountQuota`, apps/api/src/vol/service.ts in the Platinum repository).
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if ((init?.method ?? 'GET').toUpperCase() === 'PUT' && /^\/v1\/volumes\/kc-[^/]+$/.test(url.pathname)) {
        return Response.json(
          { error: 'organization has reached its 3 volume limit', code: 'quota_exceeded', limit: 'volumes', max: 3, used: 3, requested: 1 },
          { status: 403 },
        );
      }
      return faked(input, init);
    }) as typeof fetch;
    let refused: Awaited<ReturnType<typeof call>>;
    try {
      refused = await call(o.secret, 'POST', '/v1/projects/provision', { name: 'Over the limit' });
    } finally {
      globalThis.fetch = faked;
    }
    expect(refused).toEqual({
      status: 403,
      body: {
        error: 'This instance holds its most Platinum volumes (3 of 3). Delete a workspace or move the Platinum organization to a paid plan, then try again.',
        code: 'quota_exceeded',
        limit: 'volumes',
        max: 3,
        used: 3,
        requested: 1,
      },
      retryAfter: null,
      upstreamStatus: null,
    });
    expect(await projectsOf(o.accountId)).toEqual([]);
    expect(fake.volumes.size).toBe(volumesBefore);
  });

  test('a save Platinum refuses: 502 config_volume_seed_failed, no project, and the new volume is queued for deletion', async () => {
    const o = await owner();
    const before = new Set(fake.volumes.keys());
    fake.failCommit(400, 'bad_request');
    const refused = await call(o.secret, 'POST', '/v1/projects/provision', { name: 'Refused' });
    expect(refused).toMatchObject({
      status: 503,
      upstreamStatus: '502',
      body: { error: 'The config volume of the new workspace could not be created.', code: 'config_volume_seed_failed' },
    });
    expect(await projectsOf(o.accountId)).toEqual([]);
    const created = [...fake.volumes.keys()].filter((id) => !before.has(id));
    expect(created).toHaveLength(1);
    expect(await queuedDeletionOf(created[0]!)).toHaveLength(1);
  });

  test('a request that asks for git answers the same 503: seed_starter false, or a named provider', async () => {
    for (const body of [{ name: 'Client push', seed_starter: false }, { name: 'Named provider', provider: 'github' }]) {
      const o = await owner();
      const volumesBefore = fake.volumes.size;
      expect(await provision(o.secret, body)).toEqual({ status: 503, body: NOT_CONFIGURED });
      expect(await projectsOf(o.accountId)).toEqual([]);
      expect(fake.volumes.size).toBe(volumesBefore);
    }
  });

  test('an eval trial workspace answers the same 503: the trial commits its task files with git', async () => {
    // The eval runner has no route of its own into provisioning: it calls
    // runProvision as below (`projects/evals/trial-workspace.ts`).
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const result = await runProvision(
      {
        body: { name: 'Eval synthetic', starter_template: 'minimal', idempotency_key: 'eval-trial-synthetic' },
        scope: { userId: o.userId, accountId: o.accountId, accountRole: 'owner' },
        newWorkspace: true,
        projectId: crypto.randomUUID(),
        evalTrial: true,
      },
      () => {},
    );
    expect(result).toEqual({ status: 503, body: NOT_CONFIGURED });
    expect(await projectsOf(o.accountId)).toEqual([]);
    expect(fake.volumes.size).toBe(volumesBefore);
  });
});

describe('the volume deletion queue', () => {
  test('a create retried with the same workspace id keeps the volume its rollback queued: the drain drops the deletion and deletes nothing', async () => {
    const o = await owner();
    const projectId = crypto.randomUUID();
    // As Set up of a project-less workspace calls it (`POST /v1/workspaces/:id/setup`): the workspace id is the project id.
    const setUp = () => runProvision({ body: { name: 'Set up retry' }, scope: { userId: o.userId, accountId: o.accountId, accountRole: 'owner' }, projectId }, () => {});
    const before = new Set(fake.volumes.keys());
    fake.failCommit(400, 'bad_request');
    expect((await setUp()).status).toBe(502);
    const [volumeId] = [...fake.volumes.keys()].filter((id) => !before.has(id));
    expect(await queuedDeletionOf(volumeId!)).toHaveLength(1);

    // The retry opens `kc-<id>` by name: the volume the rollback queued.
    expect((await setUp()).status).toBe(201);
    expect((await volumeOf(projectId))!.volumeId).toBe(volumeId!);

    expect(await drainDeletions()).not.toContain(volumeId);
    expect(await queuedDeletionOf(volumeId!)).toEqual([]);
    const read = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=kortix.yaml`);
    expect(read.status).toBe(200);
  });

  test('a delete of the row that holds the volume while the drain checks it: the drain waits for the delete, then deletes the volume', async () => {
    const o = await owner();
    const created = await provision(o.secret, { name: 'Racing delete', starter_template: 'minimal' });
    expect(created.status).toBe(201);
    const projectId: string = created.body.project_id;
    const { volumeId } = (await volumeOf(projectId))!;
    // The deletion a rolled-back create of the same id left in the queue.
    await db.insert(platinumVolumeDeletions).values({ volumeName: volumeId, region: null, reason: 'config_volume_deleted' });

    let rowDeleted!: () => void;
    let commit!: () => void;
    const deletedInTx = new Promise<void>((resolve) => (rowDeleted = resolve));
    const committed = new Promise<void>((resolve) => (commit = resolve));
    // The row's delete runs and holds its transaction open; its trigger finds the deletion already queued.
    const deleting = db.transaction(async (tx) => {
      await tx.delete(configVolumes).where(eq(configVolumes.projectId, projectId));
      rowDeleted();
      await committed;
    });
    try {
      await deletedInTx;
      const draining = drainDeletions();
      // The drain's check waits on the row lock of the delete in flight (the
      // background publish of the create can wait on that lock too: match the check).
      const waiting = await eventually(async () => {
        const [row] = await db.execute<{ n: number }>(
          sql`select count(*)::int as n from pg_stat_activity
              where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock' and query ilike '%for share%'`,
        );
        return (row?.n ?? 0) > 0 ? true : null;
      });
      expect(waiting).toBe(true);
      commit();
      await deleting;
      expect(await draining).toContain(volumeId);
      expect(await queuedDeletionOf(volumeId)).toEqual([]);
    } finally {
      commit();
      await deleting;
    }
  });
});

describe('no managed git backend, config volumes not the default', () => {
  for (const [label, value] of [['the switch unset', ''], ['the kill switch', 'off']] as const) {
    test(`${label}: the same 503, no project, no volume`, async () => {
      config.KORTIX_CONFIG_VOLUMES = value;
      const o = await owner();
      const volumesBefore = fake.volumes.size;
      expect(await provision(o.secret, { name: 'No volumes' })).toEqual({ status: 503, body: NOT_CONFIGURED });
      expect(await projectsOf(o.accountId)).toEqual([]);
      expect(fake.volumes.size).toBe(volumesBefore);
    });
  }
});

describe('a configured managed git backend', () => {
  test('config volumes on: the repository path as before, and no config volume', async () => {
    backendConfigured = true;
    const bare = join(root, `repo-${++seq}.git`);
    execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', bare]);
    // A URL, as a backend answers: the seed push reads its host.
    nextRepo = `file://${bare}`;
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const created = await provision(o.secret, { name: 'Repo backed', starter_template: 'minimal' });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ repo_url: nextRepo, push_token: 'synthetic-push-token', repo_id: 'synthetic-repo-1', seeded: true });
    const projectId: string = created.body.project_id;
    expect(await connectionOf(projectId)).toMatchObject({ upstreamUrl: nextRepo, managed: true, provider: 'github' });
    expect(execFileSync('git', ['ls-remote', '--heads', nextRepo]).toString()).toContain('refs/heads/main');
    expect(await volumeOf(projectId)).toBeNull();
    expect(fake.volumes.size).toBe(volumesBefore);
  });
});
