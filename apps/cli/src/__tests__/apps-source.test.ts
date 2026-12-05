/**
 * `kortix apps source|stage|deploy|launch` and the App source rule (Config
 * Volume Plan P6.3). A workspace keeps App source in its project folder
 * (`/Project` of Files, mounted in a box at `/drives/project`) only when BOTH
 * hold: the workspace's flag `config_volume` is on, and the session mounts
 * `/Project`. Flag on with no mount is an error: the checkout holds a stale
 * copy from the import commit and is never read. Flag off: the checkout, even
 * when an admin shared a folder named Project. Each test runs the real CLI as
 * a process against a fake API; the box's mount is a temporary directory.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as tar from 'tar';
import { appSourcePath, projectFolderMount, projectFolderPath } from '../commands/apps-source.ts';

const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..'), 'src', 'index.ts');
const PROJECT = '11111111-2222-4333-8444-555555555555';
const OTHER = '33333333-2222-4333-8444-555555555555';
const SESSION = '22222222-3333-4444-8555-666666666666';
const APP_ID = '99999999-8888-4777-8666-555555555555';

let tmp: string;
let repo: string;
/** Where the fake box mounts `/Project` (the real box: `/drives/project`). */
let mount: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let calls: Array<{ method: string; path: string; body: unknown }> = [];
let uploaded: Uint8Array | null = null;
/** The workspace's flag `config_volume`. */
let flag = true;
/** The mounts the session drives route answers. */
let drives: Array<Record<string, unknown>> = [];
/** Folders the session should have but does not mount. */
let skipped: Array<Record<string, unknown>> = [];
/** The drives route's status when it is not 200. */
let drivesStatus = 200;
let liveDeployment: Record<string, unknown> | null = null;

function projectFolder(readOnly = false) {
  return { driveId: 'drive-1', name: 'Project', kind: 'project', mountPath: mount, readOnly, subdir: '/Project' };
}

function app() {
  return {
    app_id: APP_ID, account_id: 'account_1', project_id: PROJECT, slug: 'storefront', name: 'storefront',
    url: 'https://storefront.kortix.test', access_mode: 'private', access_revision: 1, desired_state: 'running',
    active_deployment_id: liveDeployment ? 'dep-live' : null, machine: { cpu: 1, memory_gb: 2, disk_gb: 10 }, idle_timeout_seconds: 300,
    last_request_at: null, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  };
}

const deployment = (extra: Record<string, unknown> = {}) => ({
  deployment_id: 'dep-1', app_id: APP_ID, artifact_id: 'art-1', version: 1, status: 'ready', source_kind: 'static',
  hosting_type: 'static', hosting_provider: 'platinum', runtime_spec: {}, build_spec: {}, error_code: null, error: null,
  attempt_count: 0, created_by: 'user_1', source_session_id: null, actor_type: 'human',
  created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', ...extra,
});

const artifact = (kind: string) => ({
  artifact_id: 'art-1', project_id: PROJECT, kind, status: 'ready', image_reference: null, sha256: null,
  size_bytes: null, media_type: null, error: null, created_at: '2026-01-01T00:00:00.000Z',
});

function startServer(): string {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const body = req.method === 'GET' ? null : path === '/upload-bucket/source.tar.gz' ? new Uint8Array(await req.arrayBuffer()) : await req.json().catch(() => null);
      calls.push({ method: req.method, path, body });
      const base = `/v1/workspaces/${path.startsWith(`/v1/workspaces/${OTHER}`) ? OTHER : PROJECT}`;
      if (path === base || path === `/v1/workspaces/${OTHER}`) {
        return Response.json({
          project_id: path.endsWith(OTHER) ? OTHER : PROJECT, account_id: 'account_1', name: 'Atlas', repo_url: 'https://example.test/r.git', default_branch: 'main',
          manifest_path: 'kortix.yaml', status: 'active', metadata: {}, experimental: { apps: true, config_volume: flag },
          created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
        });
      }
      if (path.endsWith(`/sessions/${SESSION}/drives`)) {
        return drivesStatus === 200 ? Response.json({ drives, personal: true, skipped }) : Response.json({ error: 'Not found' }, { status: drivesStatus });
      }
      if (path === `${base}/apps` && req.method === 'GET') return Response.json({ apps: [] });
      if (path === `${base}/apps` && req.method === 'POST') return Response.json(app());
      if (path === `${base}/apps/artifacts`) {
        const input = body as { kind?: string; image?: string } | null;
        if (input?.kind === 'oci_image') return Response.json({ artifact: { ...artifact('oci_image'), image_reference: input.image }, upload: null });
        return Response.json({ artifact: artifact('archive'), upload: { url: `http://127.0.0.1:${server!.port}/upload-bucket/source.tar.gz`, max_bytes: 10_000_000 } });
      }
      if (path === '/upload-bucket/source.tar.gz') {
        uploaded = body as Uint8Array;
        return new Response(null, { status: 200 });
      }
      if (path === `${base}/apps/artifacts/art-1/finalize`) return Response.json(artifact('archive'));
      if (path === `${base}/apps/${APP_ID}/deployments` && req.method === 'GET') return Response.json({ deployments: liveDeployment ? [liveDeployment] : [] });
      if (path === `${base}/apps/${APP_ID}/deployments`) return Response.json(deployment());
      if (path === `${base}/apps/${APP_ID}`) return Response.json(app());
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}`;
}

function writeConfig(apiBase: string): string {
  const path = join(tmp, 'config.json');
  writeFileSync(path, JSON.stringify({
    active: 'test',
    hosts: { test: { url: apiBase, token: 'tok_apps_source', user_id: 'user_1', user_email: 'user@example.test', account_id: 'account_1', logged_in_at: '2026-01-01T00:00:00.000Z' } },
  }));
  return path;
}

interface RunOptions {
  /** The CLI runs in a session's box (KORTIX_SESSION_ID, KORTIX_PROJECT_ID set). Default true. */
  inBox?: boolean;
  /** The workspace the command targets (`--project`). Default: the box's own. */
  project?: string;
  cwd?: string;
}

/** The real CLI as a process. */
async function runCli(args: string[], opts: RunOptions = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env, KORTIX_NO_UPDATE_CHECK: '1', NO_COLOR: '1', FORCE_COLOR: '0', KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_CONFIG_FILE: writeConfig(server ? `http://127.0.0.1:${server.port}` : startServer()),
  };
  for (const key of ['KORTIX_API_URL', 'KORTIX_CLI_TOKEN', 'KORTIX_FRONTEND_URL', 'KORTIX_PROJECT_ID', 'KORTIX_TOKEN', 'KORTIX_SESSION_ID', 'BASH_ENV']) delete env[key];
  if (opts.inBox !== false) {
    env.KORTIX_SESSION_ID = SESSION;
    env.KORTIX_PROJECT_ID = PROJECT;
  }
  const proc = Bun.spawn({ cmd: [process.execPath, CLI_ENTRY, ...args, '--project', opts.project ?? PROJECT], cwd: opts.cwd ?? repo, env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => proc.kill(), 20_000);
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() => clearTimeout(timeout));
  return { code, stdout, stderr };
}

function writeFile(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

const drivesCalls = () => calls.filter((c) => c.path.endsWith('/drives'));

const MANIFEST = [
  'apps:', '  storefront:', '    path: apps/storefront', '    type: static',
  '  crm:', '    path: apps/sales/crm', '    type: static',
  '  site:', '    path: web/dist', '    type: static', '',
].join('\n');

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'kortix-apps-source-')));
  repo = join(tmp, 'repo');
  mount = join(tmp, 'drives', 'project');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(mount, 'Apps'), { recursive: true });
  calls = [];
  uploaded = null;
  flag = true;
  drives = [projectFolder()];
  skipped = [];
  drivesStatus = 200;
  liveDeployment = null;
  writeFileSync(join(repo, 'kortix.yaml'), MANIFEST);
});

afterEach(() => {
  server?.stop(true);
  server = null;
  rmSync(tmp, { recursive: true, force: true });
});

describe('the App source path rule', () => {
  test('the project folder is the mount whose folder is /Project, and no other', () => {
    const mounts = [
      { driveId: 'd', name: 'Users / ana', kind: 'project', mountPath: '/drives/me', readOnly: false, subdir: '/Users/ana' },
      { driveId: 'd', name: 'Project', kind: 'project', mountPath: '/drives/project', readOnly: true, subdir: '/Project' },
    ] as const;
    expect(projectFolderMount([...mounts])).toEqual({ mountPath: '/drives/project', readOnly: true });
    expect(projectFolderMount([mounts[0]])).toBeNull();
    expect(projectFolderMount([])).toBeNull();
  });

  test('a path lands where the project folder import puts it: apps/ → Apps/, memory/ → Memory/, any other path keeps its path', () => {
    expect(projectFolderPath('apps/storefront/dist')).toBe('/Project/Apps/storefront/dist');
    expect(projectFolderPath('apps/sales/crm')).toBe('/Project/Apps/sales/crm');
    expect(projectFolderPath('memory/crm.md')).toBe('/Project/Memory/crm.md');
    expect(projectFolderPath('web/dist')).toBe('/Project/web/dist');
    expect(projectFolderPath('./web/dist/')).toBe('/Project/web/dist');
    expect(projectFolderPath('apps-old/x')).toBe('/Project/apps-old/x');
    expect(projectFolderPath('apps/../secrets')).toBe('/Project/secrets');
  });

  test('with the project folder mounted every manifest path goes to the mount; without it, to the checkout', () => {
    const folder = { mountPath: '/drives/project', readOnly: false };
    expect(appSourcePath('/work/repo', 'apps/storefront', folder)).toBe('/drives/project/Apps/storefront');
    expect(appSourcePath('/work/repo', 'apps', folder)).toBe('/drives/project/Apps');
    expect(appSourcePath('/work/repo', 'web/dist', folder)).toBe('/drives/project/web/dist');
    expect(appSourcePath('/work/repo', 'apps/storefront', null)).toBe('/work/repo/apps/storefront');
    expect(appSourcePath('/work/repo', 'web/dist', null)).toBe('/work/repo/web/dist');
    // The whole repository (and a path outside it) has no folder in the project folder.
    expect(() => appSourcePath('/work/repo', '.', folder)).toThrow('whole repository');
    expect(() => appSourcePath('/work/repo', '../x', folder)).toThrow('outside the repository');
  });
});

describe('kortix apps source', () => {
  test('flag on and /Project mounted: <mount>/Apps/<slug>, though the checkout holds a copy beside it', async () => {
    writeFile(join(repo, 'apps', 'storefront', 'index.html'), 'stale');
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(mount, 'Apps', 'storefront')}\n`);
    expect(drivesCalls()).toHaveLength(1);
  });

  test('flag off, an admin shared a folder Project: the checkout, and the drives route is not read', async () => {
    flag = false;
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(repo, 'apps', 'storefront')}\n`);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('a manifest path nested under apps/ keeps its nesting; a path outside apps/ is where the import put it', async () => {
    expect((await runCli(['apps', 'source', 'crm'])).stdout).toBe(`${join(mount, 'Apps', 'sales', 'crm')}\n`);
    expect((await runCli(['apps', 'source', 'site'])).stdout).toBe(`${join(mount, 'web', 'dist')}\n`);
  });

  test('no slug: the Apps folder; a slug with no manifest block: apps/<slug>', async () => {
    expect((await runCli(['apps', 'source'])).stdout).toBe(`${join(mount, 'Apps')}\n`);
    expect((await runCli(['apps', 'source', 'newapp'])).stdout).toBe(`${join(mount, 'Apps', 'newapp')}\n`);
  });

  test.each([
    ['too_large', 'is larger than a folder mount allows', 'Move large files'],
    ['unavailable', 'is not mounted yet', 'storage'],
    ['region', 'another region', 'new session'],
    ['moving', 'moving', 'new session'],
  ])('flag on, /Project skipped as %s: an error that names the reason and the fix, never the checkout', async (reason, said, fix) => {
    drives = [];
    skipped = [{ driveId: 'drive-1', name: '/Project', reason }];
    writeFile(join(repo, 'apps', 'storefront', 'index.html'), 'stale');
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(reason);
    expect(r.stderr).toContain(said);
    expect(r.stderr).toContain(fix);
    expect(r.stderr).toContain('never read');
  });

  test('flag on, /Project in neither mounts nor skipped (no slot, or no access): an error, not the checkout', async () => {
    drives = [];
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('not mounted');
    expect(r.stderr).toContain('slot');
  });

  test('flag on, the drives route fails: an error, never a quiet fall back', async () => {
    drivesStatus = 500;
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('folders');
  });

  test('outside a box: the checkout, and the API is not called', async () => {
    const r = await runCli(['apps', 'source', 'storefront'], { inBox: false });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(repo, 'apps', 'storefront')}\n`);
    expect(calls.filter((c) => c.path.includes('/sessions/'))).toHaveLength(0);
  });

  test('another workspace than the box’s own: the checkout, and the box’s session is not looked up', async () => {
    const r = await runCli(['apps', 'source', 'storefront'], { project: OTHER });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(repo, 'apps', 'storefront')}\n`);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('--json names the location and the access of the folder', async () => {
    expect(JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout)).toEqual({ slug: 'storefront', path: join(mount, 'Apps', 'storefront'), location: 'drive', read_only: false });
    drives = [projectFolder(true)];
    expect(JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout)).toMatchObject({ location: 'drive', read_only: true });
    flag = false;
    expect(JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout)).toEqual({ slug: 'storefront', path: join(repo, 'apps', 'storefront'), location: 'checkout', read_only: false });
  });

  test('resolves against the repository root, not the directory it runs in', async () => {
    flag = false;
    mkdirSync(join(repo, 'apps', 'web'), { recursive: true });
    const nested = join(repo, 'apps', 'web');
    expect((await runCli(['apps', 'source', 'crm'], { cwd: nested })).stdout).toBe(`${join(repo, 'apps', 'sales', 'crm')}\n`);
    expect((await runCli(['apps', 'source', 'web'], { cwd: nested })).stdout).toBe(`${join(repo, 'apps', 'web')}\n`);
  });

  test('no manifest and no git checkout above the directory: an error, not a guess', async () => {
    flag = false;
    rmSync(join(repo, 'kortix.yaml'));
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('kortix.yaml');
  });
});

describe('kortix apps stage', () => {
  test('flagged: copies the Drive source to the scratch folder without node_modules, drops files deleted from the source, keeps the scratch node_modules', async () => {
    const source = join(mount, 'Apps', 'storefront');
    writeFile(join(source, 'package.json'), '{}');
    writeFile(join(source, 'src', 'main.ts'), 'v2');
    writeFile(join(source, 'node_modules', 'big', 'index.js'), 'in the Drive');
    const scratch = join(tmp, 'scratch', 'storefront');
    writeFile(join(scratch, 'node_modules', 'kept', 'index.js'), 'installed here');
    writeFile(join(scratch, 'src', 'old.ts'), 'deleted from the source');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', scratch]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${scratch}\n`);
    expect(readFileSync(join(scratch, 'src', 'main.ts'), 'utf8')).toBe('v2');
    expect(existsSync(join(scratch, 'src', 'old.ts'))).toBe(false);
    expect(existsSync(join(scratch, 'node_modules', 'big'))).toBe(false);
    expect(readFileSync(join(scratch, 'node_modules', 'kept', 'index.js'), 'utf8')).toBe('installed here');
    // Nothing was written to the Drive.
    expect(existsSync(join(source, 'src', 'old.ts'))).toBe(false);
  });

  test('flagged and read-only: it still stages', async () => {
    drives = [projectFolder(true)];
    writeFile(join(mount, 'Apps', 'storefront', 'index.html'), 'x');
    const scratch = join(tmp, 'scratch', 'storefront');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', scratch]);
    expect(r.code).toBe(0);
    expect(existsSync(join(scratch, 'index.html'))).toBe(true);
  });

  test('a scratch folder inside the source, or the source inside the scratch folder, is refused', async () => {
    writeFile(join(mount, 'Apps', 'storefront', 'index.html'), 'x');
    const inside = await runCli(['apps', 'stage', 'storefront', '--to', join(mount, 'Apps', 'storefront', 'build')]);
    expect(inside.code).not.toBe(0);
    expect(inside.stderr).toContain('overlap');
    const around = await runCli(['apps', 'stage', 'storefront', '--to', join(mount, 'Apps')]);
    expect(around.code).not.toBe(0);
  });

  test('flag off: the checkout source is the build folder; nothing is copied', async () => {
    flag = false;
    writeFile(join(repo, 'apps', 'storefront', 'index.html'), 'x');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', join(tmp, 'scratch')]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(repo, 'apps', 'storefront')}\n`);
    expect(existsSync(join(tmp, 'scratch'))).toBe(false);
  });

  test('flag on, /Project skipped: an error', async () => {
    drives = [];
    skipped = [{ driveId: 'drive-1', name: '/Project', reason: 'too_large' }];
    const r = await runCli(['apps', 'stage', 'storefront', '--to', join(tmp, 'scratch')]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('too_large');
  });
});

describe('kortix apps deploy', () => {
  async function archiveEntries(): Promise<string[]> {
    expect(uploaded).not.toBeNull();
    const file = join(tmp, 'uploaded.tar.gz');
    writeFileSync(file, uploaded!);
    const entries: string[] = [];
    await tar.t({ file, onentry: (entry) => entries.push(entry.path.replace(/^\.\//, '')) });
    return entries;
  }
  const deployCall = () => calls.find((c) => c.method === 'POST' && c.path.endsWith('/deployments'));

  function git(...args: string[]): string {
    const result = Bun.spawnSync(['git', ...args], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'Synthetic', GIT_COMMITTER_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'agent@example.test', GIT_COMMITTER_EMAIL: 'agent@example.test' } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  test('flag on: the manifest path deploys the Drive folder, not the checkout copy, and records where it came from', async () => {
    writeFile(join(mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    writeFile(join(repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    const entries = await archiveEntries();
    expect(entries).toContain('from-drive.html');
    expect(entries).not.toContain('from-checkout.html');
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
    expect(deployCall()?.body).not.toHaveProperty('source_commit');
  });

  test('flag on, /Project skipped, the checkout holds a copy: refuses before any upload', async () => {
    drives = [];
    skipped = [{ driveId: 'drive-1', name: '/Project', reason: 'too_large' }];
    writeFile(join(repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('too_large');
    expect(uploaded).toBeNull();
    expect(calls.some((c) => c.path.includes('/artifacts'))).toBe(false);
  });

  test('flag on: a scratch build deployed with --manifest-app takes the block and records the Drive source', async () => {
    writeFile(join(tmp, 'scratch', 'dist', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', join(tmp, 'scratch', 'dist'), '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('index.html');
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
  });

  test('flag on: the Drive folder as the path, with --manifest-app, takes the block', async () => {
    writeFile(join(mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    writeFileSync(join(repo, 'kortix.yaml'), ['apps:', '  storefront:', '    path: apps/storefront', '    type: static', '    labels: [site]', ''].join('\n'));
    const r = await runCli(['apps', 'deploy', join(mount, 'Apps', 'storefront'), '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ labels: ['site'] });
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
  });

  test('flag on: the checkout copy of the App is refused without --force, and deployed with it', async () => {
    writeFile(join(repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const refused = await runCli(['apps', 'deploy', 'apps/storefront', '--manifest-app', 'storefront', '--no-wait']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain(join(mount, 'Apps', 'storefront'));
    expect(refused.stderr).toContain('--force');
    expect(uploaded).toBeNull();
    const forced = await runCli(['apps', 'deploy', 'apps/storefront', '--manifest-app', 'storefront', '--force', '--no-wait']);
    expect(forced.code).toBe(0);
    expect(await archiveEntries()).toContain('from-checkout.html');
  });

  test('a path outside every block that exists nowhere fails plainly, with no folder read', async () => {
    writeFile(join(mount, 'Apps', 'nope', 'index.html'), 'x');
    const r = await runCli(['apps', 'deploy', 'apps/nope', '--slug', 'nope', '--type', 'static', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('does not exist');
    expect(drivesCalls()).toHaveLength(0);
  });

  test('flag off, a live deployment from the Drive: a checkout deploy is refused without --force, and goes with it', async () => {
    flag = false;
    git('init', '-b', 'main');
    writeFile(join(repo, 'apps', 'storefront', 'index.html'), 'x');
    git('add', '.');
    git('commit', '-m', 'base');
    liveDeployment = deployment({ deployment_id: 'dep-live', version: 4, source_ref: 'drive:/Project/Apps/storefront' });
    const refused = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('drive:/Project/Apps/storefront');
    expect(refused.stderr).toContain('--force');
    expect(uploaded).toBeNull();
    const forced = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--force', '--no-wait']);
    expect(forced.code).toBe(0);
    expect(deployCall()?.body).toMatchObject({ source_force: true });
  });

  test('flag off, a live deployment from a git branch: the checkout deploy goes as before', async () => {
    flag = false;
    git('init', '-b', 'main');
    writeFile(join(repo, 'apps', 'storefront', 'index.html'), 'x');
    git('add', '.');
    git('commit', '-m', 'base');
    liveDeployment = deployment({ deployment_id: 'dep-live', source_ref: 'main', source_commit: git('rev-parse', 'HEAD') });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(deployCall()?.body).toMatchObject({ source_ref: 'main' });
    expect(drivesCalls()).toHaveLength(0);
  });

  test('flag off, an admin shared a folder Project: the checkout deploys and the drives route is not read', async () => {
    flag = false;
    writeFile(join(repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('from-checkout.html');
    expect(drivesCalls()).toHaveLength(0);
  });

  test('an --image deploy reads no folders: it works when the drives route answers 404', async () => {
    drivesStatus = 404;
    const r = await runCli(['apps', 'deploy', '--image', 'nginx:1.27-alpine', '--slug', 'nginx', '--command', '["nginx"]', '--port', '80', '--no-wait']);
    expect(r.code).toBe(0);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('a deploy to another workspace than the box’s own reads no folders', async () => {
    drivesStatus = 404;
    writeFile(join(tmp, 'site', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', join(tmp, 'site'), '--slug', 'storefront', '--type', 'static', '--no-wait'], { project: OTHER });
    expect(r.code).toBe(0);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('an explicit path outside every manifest block reads no folders', async () => {
    drivesStatus = 404;
    writeFile(join(tmp, 'site', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', join(tmp, 'site'), '--slug', 'storefront', '--type', 'static', '--no-wait']);
    expect(r.code).toBe(0);
    expect(drivesCalls()).toHaveLength(0);
  });
});

describe('kortix apps launch', () => {
  test('flag on: the template files go to the Drive, kortix.yaml keeps path: apps/<slug>, the steps name the Drive folder', async () => {
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    expect(r.code).toBe(0);
    const dir = join(mount, 'Apps', 'pricewatch');
    for (const file of ['Dockerfile', 'runner.js', 'watch.js']) expect(existsSync(join(dir, file))).toBe(true);
    expect(existsSync(join(repo, 'apps', 'pricewatch'))).toBe(false);
    expect(readFileSync(join(repo, 'kortix.yaml'), 'utf8')).toContain('path: apps/pricewatch');
    expect(r.stdout).toContain(`wrote ${join(dir, 'watch.js')}`);
    expect(r.stdout).toContain('kortix apps deploy --manifest-app pricewatch');
    expect(r.stdout).not.toMatch(/(^|[\s'"])apps\/pricewatch/m);
  });

  test('flag on, /Project skipped: refuses before it writes anything', async () => {
    drives = [];
    skipped = [{ driveId: 'drive-1', name: '/Project', reason: 'too_large' }];
    const before = readFileSync(join(repo, 'kortix.yaml'), 'utf8');
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('too_large');
    expect(readFileSync(join(repo, 'kortix.yaml'), 'utf8')).toBe(before);
    expect(existsSync(join(repo, 'apps', 'pricewatch'))).toBe(false);
  });

  test('flag on, /Project read-only: refuses before it writes anything', async () => {
    drives = [projectFolder(true)];
    const before = readFileSync(join(repo, 'kortix.yaml'), 'utf8');
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('read-only');
    expect(readFileSync(join(repo, 'kortix.yaml'), 'utf8')).toBe(before);
    expect(existsSync(join(mount, 'Apps', 'pricewatch'))).toBe(false);
  });

  test('flag off, an admin shared a folder Project: the files go to apps/<slug> in the checkout', async () => {
    flag = false;
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    expect(r.code).toBe(0);
    expect(existsSync(join(repo, 'apps', 'pricewatch', 'watch.js'))).toBe(true);
    expect(existsSync(join(mount, 'Apps', 'pricewatch'))).toBe(false);
    expect(r.stdout).toContain('wrote apps/pricewatch/watch.js');
    expect(r.stdout).toContain('kortix apps deploy apps/pricewatch');
  });
});
