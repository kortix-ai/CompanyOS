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
 *   starter's message. Its config reads and saves through the config routes.
 * - No backend, config volumes not the default (the switch unset) or killed
 *   (`off`), or a request that asks for git (`seed_starter: false`, a named
 *   `provider`): the same 503 as before, no project and no volume.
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

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, configVolumes, projectGitConnections, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { seedAccount } = await import('./helpers/integration-fixtures');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { buildProjectSeedFiles } = await import('../projects/seed-files');
const { DEFAULT_STARTER_TEMPLATE_ID } = await import('../projects/starter');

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
async function owner(): Promise<{ accountId: string; secret: string }> {
  const label = `cv-provision-${++seq}`;
  const accountId = await seedAccount(label);
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`${label}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId, accountId, accountRole: 'owner' }]);
  const { secretKey } = await createAccountToken({ accountId, userId, name: label });
  return { accountId, secret: secretKey };
}

async function call(secret: string, method: 'GET' | 'POST', path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

const provision = (secret: string, body: Record<string, unknown>) => call(secret, 'POST', '/v1/projects/provision', body);

const projectsOf = (accountId: string) =>
  db.select({ projectId: projects.projectId, repoUrl: projects.repoUrl }).from(projects).where(eq(projects.accountId, accountId));

const volumeOf = async (projectId: string) =>
  (await db.select().from(configVolumes).where(eq(configVolumes.projectId, projectId)).limit(1))[0] ?? null;

const connectionOf = async (projectId: string) =>
  (await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, projectId)).limit(1))[0] ?? null;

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

    // The version list names the author and the message (from the path index: Platinum stores neither).
    const versions = await call(o.secret, 'GET', `/v1/projects/${projectId}/config/versions`);
    expect(versions.status).toBe(200);
    expect(versions.body.head).toBe(row!.headVersionId);
    expect(versions.body.versions[0]).toMatchObject({
      id: row!.headVersionId,
      author: STARTER_AUTHOR,
      message: `Create the workspace from the ${DEFAULT_STARTER_TEMPLATE_ID} starter`,
    });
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
