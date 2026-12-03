/**
 * Integration test (real Postgres, real app over HTTP, Platinum faked at
 * `fetch`, git from local bare repositories): a workspace served from its
 * config volume (flag `config_volume` on and a volume head) refuses every
 * config write to its default branch in git, with 409
 * `served_from_config_volume`, until plan task P4 writes to the volume.
 * Every reader serves the volume, so a write that landed in git would change
 * nothing the workspace runs: a deleted trigger would keep firing.
 *
 * The refusal sits where every config write passes:
 * - the commit writer (`commitMultipleFilesToBranch`): trigger delete and
 *   disable, the agent-scope edit, the connector delete, and the files a
 *   skill removal deletes;
 * - the merge (`mergeBranches`): a change-request merge into the default branch;
 * - the git proxy's receive-pack gate: a push of the default branch.
 *
 * It fails closed: a served manifest that cannot be read makes every path
 * that is not content a config path, and a push the proxy cannot check is
 * refused. Session branches and paths that are not config are unchanged, and
 * with the flag off every write lands as before.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, changeRequests, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedProject } = await import('./helpers/integration-fixtures');
const { insertIntoView } = await import('./helpers/compat-views');
const { createAccountToken } = await import('../repositories/account-tokens');
const { resetConfigSourceWarnings } = await import('../projects/config-source');
const { app } = await import('../index');

const V1 = `vc_${'1'.padStart(26, '0')}`;
const SERVED = 'served_from_config_volume';

/** The same config in git and on the volume, as an import leaves it. */
const MANIFEST = `default_agent: worker
agents:
  worker:
    connectors: [side-conn]
    secrets: [SIDE_KEY]
connectors:
  - slug: side-conn
    provider: mcp
    url: http://127.0.0.1:9/mcp
triggers:
  - slug: side-hook
    type: webhook
    secret_env: SIDE_HOOK_SECRET
    prompt: synthetic
  - slug: side-cron
    type: cron
    cron: "0 9 * * *"
    prompt: synthetic
`;

const fake = fakePlatinum();
// Points the API's mirror cache into a temporary directory for the whole file.
const cache = createLocalGitUpstream('config-volume-write-refusal');
const root = mkdtempSync(join(tmpdir(), 'kortix-cv-write-refusal-'));
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
let gitServer: ReturnType<typeof Bun.serve>;
let apiServer: ReturnType<typeof Bun.serve>;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd, stdio: 'pipe' })
    .toString()
    .trim();

/**
 * `git http-backend` behind a local HTTP server: the git proxy's upstream for
 * a push, and the mirror's remote for the push check. Serves every bare
 * repository under `root`.
 */
function startGitServer(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? new Uint8Array(await req.arrayBuffer()) : null;
      const proc = Bun.spawn(['git', 'http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get('content-type') ?? '',
          ...(body ? { CONTENT_LENGTH: String(body.length) } : {}),
          HTTP_CONTENT_ENCODING: req.headers.get('content-encoding') ?? '',
          GIT_PROTOCOL: req.headers.get('git-protocol') ?? '',
          // http-backend takes a push only from an authenticated user.
          REMOTE_USER: 'synthetic',
          REMOTE_ADDR: '127.0.0.1',
        },
        stdin: body ? new Blob([body]) : 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const out = Buffer.from(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;
      const end = out.indexOf('\r\n\r\n');
      const headers = new Headers();
      let status = 200;
      for (const line of out.subarray(0, end).toString('latin1').split('\r\n')) {
        const at = line.indexOf(':');
        const name = line.slice(0, at).trim();
        const value = line.slice(at + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else if (name) headers.set(name, value);
      }
      return new Response(out.subarray(end + 4), { status, headers });
    },
  });
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-write-refusal');
  fake.install();
  // The commit writer pushes to a local bare repository without a token.
  process.env.KORTIX_LOCAL_DEV = '1';
  gitServer = startGitServer();
  apiServer = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  apiServer?.stop(true);
  gitServer?.stop(true);
  fake.uninstall();
  cache.remove();
  rmSync(root, { recursive: true, force: true });
});

let labels = 0;

/** Writes `files` (path → content) into the checkout `work`. */
function writeFiles(work: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
}

/**
 * A bare repository under `root`: `MANIFEST` and a README on `main`, with
 * `main` added or replacing; a branch per entry of `branches`, each from `main`.
 */
function bareRepo(label: string, branches: Record<string, Record<string, string>> = {}, main: Record<string, string> = {}): string {
  const bare = join(root, `${label}.git`);
  const work = join(root, `${label}-work`);
  git(root, 'init', '-q', '--bare', '--initial-branch=main', bare);
  git(root, 'init', '-q', '--initial-branch=main', work);
  writeFiles(work, { 'kortix.yaml': MANIFEST, 'README.md': '# synthetic\n', ...main });
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'seed');
  git(work, 'push', '-q', bare, 'main');
  for (const [branch, files] of Object.entries(branches)) {
    git(work, 'checkout', '-q', '-b', branch, 'main');
    writeFiles(work, files);
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', `seed ${branch}`);
    git(work, 'push', '-q', bare, branch);
  }
  return bare;
}

const tipOf = (bare: string, branch = 'main') => git(root, '--git-dir', bare, 'rev-parse', `refs/heads/${branch}`);
const fileAt = (bare: string, path: string, branch = 'main') => git(root, '--git-dir', bare, 'show', `refs/heads/${branch}:${path}`);

/**
 * A workspace whose git holds `MANIFEST` (and `main`), with the flag on (a
 * volume head holding `MANIFEST`: served from its volume) or off. `over:
 * 'http'` makes git reach it through `git http-backend` (the git proxy's
 * upstream).
 */
async function workspace(
  flag: 'on' | 'off',
  opts: { over?: 'path' | 'http'; branches?: Record<string, Record<string, string>>; main?: Record<string, string> } = {},
) {
  const label = `cvwr-${flag}-${++labels}`;
  const bare = bareRepo(label, opts.branches, opts.main);
  const projectId =
    flag === 'on'
      ? (await workspaceWithVolume(fake, label, { [V1]: { 'kortix.yaml': MANIFEST } })).projectId
      : (await seedProject(label)).project_id;
  const repoUrl = opts.over === 'http' ? `http://127.0.0.1:${gitServer.port}/${label}.git` : bare;
  await db
    .update(projects)
    .set({ repoUrl, metadata: { experimental: { config_volume: flag === 'on' } } })
    .where(eq(projects.projectId, projectId));
  resetConfigSourceWarnings();
  const [row] = await db.select({ accountId: projects.accountId }).from(projects).where(eq(projects.projectId, projectId));
  const owner = crypto.randomUUID();
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${owner}::uuid, ${`cvwr-${owner.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId: owner, accountId: row!.accountId, accountRole: 'owner' });
  const token = (await createAccountToken({ accountId: row!.accountId, userId: owner, name: 'synthetic-write-refusal' })).secretKey;
  return { projectId, accountId: row!.accountId, owner, token, bare, label };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

async function call(w: Workspace, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { text };
  }
  return { status: res.status, body: json };
}

/** The config writes the commit writer carries, each through its route. */
const WRITES: Array<{ name: string; run: (w: Workspace) => ReturnType<typeof call> }> = [
  { name: 'trigger delete', run: (w) => call(w, 'DELETE', `/v1/projects/${w.projectId}/triggers/side-hook`) },
  { name: 'trigger disable', run: (w) => call(w, 'PATCH', `/v1/projects/${w.projectId}/triggers/side-cron`, { enabled: false }) },
  { name: 'agent-scope edit', run: (w) => call(w, 'PUT', `/v1/projects/${w.projectId}/agents/worker/scope`, { env: [] }) },
  { name: 'connector delete', run: (w) => call(w, 'DELETE', `/v1/connectors/projects/${w.projectId}/connectors/side-conn`) },
];

describe('the commit writer: config writes to the default branch', () => {
  for (const write of WRITES) {
    test(`${write.name}: flag on answers 409 ${SERVED} and git is unchanged; flag off commits`, async () => {
      const on = await workspace('on');
      const before = tipOf(on.bare);
      const refused = await write.run(on);
      expect(refused).toMatchObject({ status: 409, body: { code: SERVED } });
      expect(tipOf(on.bare)).toBe(before);

      const off = await workspace('off');
      const offBefore = tipOf(off.bare);
      const landed = await write.run(off);
      expect(landed.status).toBe(200);
      expect(tipOf(off.bare)).not.toBe(offBefore);
    });
  }

  /**
   * Git gained a skill after the import (a write before the flag turned on),
   * its registry in an imported file. The served manifest, the volume's,
   * imports nothing, so the file the removal rewrites, `config/skills.yaml`,
   * is no config path by its rules: the paths the removal deletes carry the
   * refusal alone.
   */
  const SKILL_IN_IMPORT = {
    'kortix.yaml': `${MANIFEST}imports:\n  - config/skills.yaml\n`,
    'config/skills.yaml': 'skills:\n  side-skill: skills/side-skill\n',
    'skills/side-skill/SKILL.md': '---\nname: side-skill\ndescription: synthetic\n---\n\n# side-skill\n',
  };
  const removeSkill = (w: Workspace) =>
    call(w, 'POST', `/v1/projects/${w.projectId}/skills/remove`, { folder: 'skills/side-skill', confirm: true });

  test(`skill removal: the deleted skill files alone answer 409 ${SERVED} and git is unchanged; flag off removes them`, async () => {
    const on = await workspace('on', { main: SKILL_IN_IMPORT });
    const before = tipOf(on.bare);
    const refused = await removeSkill(on);
    expect(refused).toMatchObject({ status: 409, body: { code: SERVED } });
    expect(String(refused.body.error)).toContain('(skills/side-skill/SKILL.md)');
    expect(tipOf(on.bare)).toBe(before);

    const off = await workspace('off', { main: SKILL_IN_IMPORT });
    const landed = await removeSkill(off);
    expect(landed).toMatchObject({ status: 200, body: { removed: ['skills/side-skill/SKILL.md'] } });
    expect(() => fileAt(off.bare, 'skills/side-skill/SKILL.md')).toThrow();
  });
});

describe('the merge: a change request into the default branch', () => {
  /** A change request of `branch` into `main`, opened by the workspace owner. */
  async function openCr(w: Workspace, branch: string, number: number) {
    await db.insert(changeRequests).values({
      accountId: w.accountId,
      projectId: w.projectId,
      number,
      title: `synthetic ${branch}`,
      baseRef: 'main',
      headRef: branch,
      status: 'open',
      createdBy: w.owner,
    });
    return call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${number}/merge`, {});
  }
  const plain = { 'cr-plain': { 'notes/plain.txt': 'synthetic\n' } };
  const branches = { 'cr-config': { 'kortix.yaml': `${MANIFEST}# synthetic change\n` }, ...plain };
  /** Six config paths (convention files): the answer names the first five, as its message does. */
  const SIX_CONFIG_PATHS = ['AGENTS.md', 'agents/a.md', 'commands/c.md', 'prompts/p.md', 'skills/s/SKILL.md', 'tools/t.ts'];

  test(`flag on: a merge that changes kortix.yaml or six config paths answers 409 ${SERVED} naming at most five; one that changes only a plain file merges`, async () => {
    const w = await workspace('on', {
      branches: { ...branches, 'cr-six': Object.fromEntries(SIX_CONFIG_PATHS.map((path) => [path, 'synthetic\n'])) },
    });
    const before = tipOf(w.bare);
    const refused = await openCr(w, 'cr-config', 1);
    expect(refused).toMatchObject({ status: 409, body: { code: SERVED, paths: ['kortix.yaml'] } });
    expect(tipOf(w.bare)).toBe(before);
    const many = await openCr(w, 'cr-six', 3);
    expect(many).toMatchObject({ status: 409, body: { code: SERVED } });
    expect(many.body.paths).toEqual(SIX_CONFIG_PATHS.slice(0, 5));
    expect(tipOf(w.bare)).toBe(before);
    const merged = await openCr(w, 'cr-plain', 2);
    expect(merged.status).toBe(200);
    expect(fileAt(w.bare, 'notes/plain.txt')).toBe('synthetic');
  });

  test(`flag on, the served manifest unreadable: a merge that changes only a plain file answers 409 ${SERVED}; once it reads, the same merge lands`, async () => {
    const w = await workspace('on', { branches: plain });
    const before = tipOf(w.bare);
    // Every Platinum read of the served manifest fails: the rule cannot name
    // the config paths, so every path that is not content is one.
    fake.inject(/kortix\.yaml/, 500, 'internal', 10);
    const refused = await openCr(w, 'cr-plain', 1).finally(() => fake.clearFaults());
    expect(refused).toMatchObject({ status: 409, body: { code: SERVED, paths: ['notes/plain.txt'] } });
    expect(tipOf(w.bare)).toBe(before);
    const merged = await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/1/merge`, {});
    expect(merged.status).toBe(200);
    expect(fileAt(w.bare, 'notes/plain.txt')).toBe('synthetic');
  });

  test('flag off: the merge that changes kortix.yaml lands', async () => {
    const w = await workspace('off', { branches });
    const merged = await openCr(w, 'cr-config', 1);
    expect(merged.status).toBe(200);
    expect(fileAt(w.bare, 'kortix.yaml')).toContain('# synthetic change');
  });
});

describe('the git proxy: a push through POST /v1/git/:project/git-receive-pack', () => {
  /**
   * A clone of `w`'s repository with `path` changed and committed; `git push`
   * of HEAD to `ref` through the proxy. Async: the API serves the push from
   * this process.
   */
  async function push(w: Workspace, path: string, ref: string): Promise<{ ok: boolean; output: string }> {
    const work = mkdtempSync(join(root, `${w.label}-client-`));
    git(root, 'clone', '-q', '--branch', 'main', w.bare, work);
    mkdirSync(dirname(join(work, path)), { recursive: true });
    // The manifest stays valid YAML: the push gate refuses one that is not.
    writeFileSync(join(work, path), path === 'kortix.yaml' ? `${MANIFEST}# synthetic ${ref}\n` : `synthetic ${ref}\n`);
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', `synthetic ${path}`);
    const remote = `http://x-access-token:${w.token}@127.0.0.1:${apiServer.port}/v1/git/${w.projectId}.git`;
    const proc = Bun.spawn(['git', 'push', remote, `HEAD:${ref}`], {
      cwd: work,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ok: code === 0, output: `${stdout}${stderr}` };
  }

  test(`flag on: a push of main that changes kortix.yaml is refused (${SERVED}); a branch push and a plain-file push of main land`, async () => {
    const w = await workspace('on', { over: 'http' });
    const before = tipOf(w.bare);
    const refused = await push(w, 'kortix.yaml', 'refs/heads/main');
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain(SERVED);
    expect(tipOf(w.bare)).toBe(before);

    const branch = await push(w, 'kortix.yaml', 'refs/heads/session-synthetic');
    expect(branch).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'kortix.yaml', 'session-synthetic')).toContain('# synthetic refs/heads/session-synthetic');

    const plain = await push(w, 'notes/plain.txt', 'refs/heads/main');
    expect(plain).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'notes/plain.txt')).toBe('synthetic refs/heads/main');
  });

  test('flag off: a push of main that changes kortix.yaml lands', async () => {
    const w = await workspace('off', { over: 'http' });
    const landed = await push(w, 'kortix.yaml', 'refs/heads/main');
    expect(landed).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'kortix.yaml')).toContain('# synthetic refs/heads/main');
  });

  /**
   * The receive-pack request of a push of `main` from its tip to a new
   * commit, whose pack names one object and holds none: it does not index,
   * so the proxy cannot read the paths the push changes. The report-status
   * text of the answer.
   */
  async function pushUncheckable(w: Workspace): Promise<{ status: number; report: string }> {
    const command = `${tipOf(w.bare)} ${'1'.repeat(40)} refs/heads/main\0report-status\n`;
    const commands = `${(command.length + 4).toString(16).padStart(4, '0')}${command}0000`;
    const pack = Buffer.from([...Buffer.from('PACK'), 0, 0, 0, 2, 0, 0, 0, 1]);
    const res = await app.request(`/v1/git/${w.projectId}.git/git-receive-pack`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/x-git-receive-pack-request' },
      body: Buffer.concat([Buffer.from(commands, 'latin1'), pack]),
    });
    return { status: res.status, report: await res.text() };
  }

  test(`flag on: a push of main the proxy cannot check (its pack does not index) is refused (${SERVED}); flag off forwards it to git`, async () => {
    const on = await workspace('on', { over: 'http' });
    const before = tipOf(on.bare);
    const refused = await pushUncheckable(on);
    expect(refused.status).toBe(200);
    expect(refused.report).toContain(`ng refs/heads/main ${SERVED}`);
    expect(refused.report).toContain('(the push could not be checked)');
    expect(tipOf(on.bare)).toBe(before);

    // The same push with the flag off reaches git, which refuses the pack itself.
    const off = await workspace('off', { over: 'http' });
    const offBefore = tipOf(off.bare);
    const forwarded = await pushUncheckable(off);
    expect(forwarded.report).not.toContain(SERVED);
    expect(forwarded.report).toContain('ng refs/heads/main');
    expect(tipOf(off.bare)).toBe(offBefore);
  });
});
