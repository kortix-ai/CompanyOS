/**
 * `kortix apps source` and the App source path rule (Config Volume Plan P6.3):
 * in a session whose box mounts the workspace's project folder (`/Project` of
 * Files, flag `config_volume`), the source of `apps/<slug>` lives at
 * `<mount>/Apps/<slug>`. Without that mount it stays at `apps/<slug>` in the
 * checkout. Each test runs the real CLI as a process against a fake API; the
 * box's mount is a temporary directory.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as tar from 'tar';
import { appSourcePath, projectFolderMount } from '../commands/apps-source.ts';

const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..'), 'src', 'index.ts');
const PROJECT = '11111111-2222-4333-8444-555555555555';
const SESSION = '22222222-3333-4444-8555-666666666666';
const APP_ID = '99999999-8888-4777-8666-555555555555';

let tmp: string;
let repo: string;
/** Where the fake box mounts `/Project` (the real box: `/drives/project`). */
let mount: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let calls: Array<{ method: string; path: string; body: unknown }> = [];
let uploaded: Uint8Array | null = null;
/** The mounts the session drives route answers; null = the route answers 500. */
let drives: Array<Record<string, unknown>> | null = [];

function projectFolder(readOnly = false) {
  return { driveId: 'drive-1', name: 'Project', kind: 'project', mountPath: mount, readOnly, subdir: '/Project' };
}

function app() {
  return {
    app_id: APP_ID, account_id: 'account_1', project_id: PROJECT, slug: 'storefront', name: 'storefront',
    url: 'https://storefront.kortix.test', access_mode: 'private', access_revision: 1, desired_state: 'running',
    active_deployment_id: null, machine: { cpu: 1, memory_gb: 2, disk_gb: 10 }, idle_timeout_seconds: 300,
    last_request_at: null, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  };
}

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
      const base = `/v1/workspaces/${PROJECT}`;
      if (path === base) {
        return Response.json({
          project_id: PROJECT, account_id: 'account_1', name: 'Atlas', repo_url: 'https://example.test/r.git', default_branch: 'main',
          manifest_path: 'kortix.yaml', status: 'active', metadata: {}, experimental: { apps: true },
          created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
        });
      }
      if (path === `${base}/sessions/${SESSION}/drives`) {
        return drives ? Response.json({ drives, personal: true, skipped: [] }) : Response.json({ error: 'boom' }, { status: 500 });
      }
      if (path === `${base}/apps` && req.method === 'GET') return Response.json({ apps: [] });
      if (path === `${base}/apps` && req.method === 'POST') return Response.json(app());
      if (path === `${base}/apps/artifacts`) {
        return Response.json({ artifact: artifact('archive'), upload: { url: `http://127.0.0.1:${server!.port}/upload-bucket/source.tar.gz`, max_bytes: 10_000_000 } });
      }
      if (path === '/upload-bucket/source.tar.gz') {
        uploaded = body as Uint8Array;
        return new Response(null, { status: 200 });
      }
      if (path === `${base}/apps/artifacts/art-1/finalize`) return Response.json(artifact('archive'));
      if (path === `${base}/apps/${APP_ID}/deployments`) {
        return Response.json({
          deployment_id: 'dep-1', app_id: APP_ID, artifact_id: 'art-1', version: 1, status: 'ready', source_kind: 'static',
          hosting_type: 'static', hosting_provider: 'platinum', runtime_spec: {}, build_spec: {}, error_code: null, error: null,
          attempt_count: 0, created_by: 'user_1', source_session_id: null, actor_type: 'human',
          created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
        });
      }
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

/** The real CLI in `repo`; `inBox` sets the session id the box injects. */
async function runCli(args: string[], opts: { inBox?: boolean } = { inBox: true }) {
  const env: Record<string, string | undefined> = {
    ...process.env, KORTIX_NO_UPDATE_CHECK: '1', NO_COLOR: '1', FORCE_COLOR: '0', KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_CONFIG_FILE: writeConfig(startServer()),
  };
  for (const key of ['KORTIX_API_URL', 'KORTIX_CLI_TOKEN', 'KORTIX_FRONTEND_URL', 'KORTIX_PROJECT_ID', 'KORTIX_TOKEN', 'KORTIX_SESSION_ID', 'BASH_ENV']) delete env[key];
  if (opts.inBox) env.KORTIX_SESSION_ID = SESSION;
  const proc = Bun.spawn({ cmd: [process.execPath, CLI_ENTRY, ...args, '--project', PROJECT], cwd: repo, env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => proc.kill(), 20_000);
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() => clearTimeout(timeout));
  return { code, stdout, stderr };
}

function writeFile(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

const MANIFEST = ['apps:', '  storefront:', '    path: apps/storefront', '    type: static', '  crm:', '    path: apps/sales/crm', '    type: static', '  site:', '    path: web/dist', '    type: static', ''].join('\n');

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'kortix-apps-source-')));
  repo = join(tmp, 'repo');
  mount = join(tmp, 'drives', 'project');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(mount, 'Apps'), { recursive: true });
  calls = [];
  uploaded = null;
  drives = [projectFolder()];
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
      { driveId: 'd', name: 'Project', kind: 'project', mountPath: '/drives/project-2', readOnly: false, subdir: '/Company/Project' },
    ] as const;
    expect(projectFolderMount([...mounts])).toEqual({ mountPath: '/drives/project', readOnly: true });
    expect(projectFolderMount([mounts[0]])).toBeNull();
    expect(projectFolderMount([])).toBeNull();
  });

  test('apps/<path> maps to Apps/<path> under the mount; any other path, and the unflagged case, stay in the checkout', () => {
    const root = { mountPath: '/drives/project', readOnly: false };
    expect(appSourcePath('/work/repo', 'apps/storefront', root)).toBe('/drives/project/Apps/storefront');
    expect(appSourcePath('/work/repo', 'apps/sales/crm/dist', root)).toBe('/drives/project/Apps/sales/crm/dist');
    expect(appSourcePath('/work/repo', 'apps', root)).toBe('/drives/project/Apps');
    expect(appSourcePath('/work/repo', './apps/storefront/', root)).toBe('/drives/project/Apps/storefront');
    expect(appSourcePath('/work/repo', 'apps/storefront', null)).toBe('/work/repo/apps/storefront');
    expect(appSourcePath('/work/repo', 'web/dist', root)).toBe('/work/repo/web/dist');
    expect(appSourcePath('/work/repo', 'apps-old/x', root)).toBe('/work/repo/apps-old/x');
    // A path that climbs out of apps/ is not an App path.
    expect(appSourcePath('/work/repo', 'apps/../secrets', root)).toBe('/work/repo/secrets');
  });
});

describe('kortix apps source', () => {
  test('flagged box: prints <mount>/Apps/<slug> and nothing else', async () => {
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(mount, 'Apps', 'storefront')}\n`);
    expect(calls.some((c) => c.path === `/v1/workspaces/${PROJECT}/sessions/${SESSION}/drives`)).toBe(true);
  });

  test('flagged box: a manifest path nested under apps/ keeps its nesting; a path outside apps/ stays in the checkout', async () => {
    expect((await runCli(['apps', 'source', 'crm'])).stdout).toBe(`${join(mount, 'Apps', 'sales', 'crm')}\n`);
    expect((await runCli(['apps', 'source', 'site'])).stdout).toBe(`${join(repo, 'web', 'dist')}\n`);
  });

  test('flagged box, no slug: prints the Apps folder', async () => {
    expect((await runCli(['apps', 'source'])).stdout).toBe(`${join(mount, 'Apps')}\n`);
  });

  test('a slug with no manifest block defaults to apps/<slug>', async () => {
    expect((await runCli(['apps', 'source', 'newapp'])).stdout).toBe(`${join(mount, 'Apps', 'newapp')}\n`);
  });

  test('unflagged box (no /Project mount): apps/<slug> in the checkout', async () => {
    drives = [{ ...projectFolder(), name: 'Users / ana', subdir: '/Users/ana', mountPath: '/drives/me' }];
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(repo, 'apps', 'storefront')}\n`);
  });

  test('outside a box (no session id): apps/<slug> in the checkout, and no drives call', async () => {
    const r = await runCli(['apps', 'source', 'storefront'], { inBox: false });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(repo, 'apps', 'storefront')}\n`);
    expect(calls.some((c) => c.path.endsWith('/drives'))).toBe(false);
  });

  test('--json names the location and the access of the folder', async () => {
    const flagged = JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout);
    expect(flagged).toEqual({ slug: 'storefront', path: join(mount, 'Apps', 'storefront'), location: 'drive', read_only: false });
    drives = [projectFolder(true)];
    const readOnly = JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout);
    expect(readOnly).toMatchObject({ location: 'drive', read_only: true });
    drives = [];
    const plain = JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout);
    expect(plain).toEqual({ slug: 'storefront', path: join(repo, 'apps', 'storefront'), location: 'checkout', read_only: false });
  });

  test('a failed read of the session folders is an error, never a silent fall back to the checkout path', async () => {
    drives = null;
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('folders');
  });
});

describe('kortix apps deploy on a flagged box', () => {
  async function archiveEntries(): Promise<string[]> {
    expect(uploaded).not.toBeNull();
    const file = join(tmp, 'uploaded.tar.gz');
    writeFileSync(file, uploaded!);
    const entries: string[] = [];
    await tar.t({ file, onentry: (entry) => entries.push(entry.path.replace(/^\.\//, '')) });
    return entries;
  }

  test('the manifest block path apps/storefront deploys the Drive folder, not the checkout copy', async () => {
    writeFile(join(mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    writeFile(join(repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.stderr).not.toContain('does not exist');
    expect(r.code).toBe(0);
    const entries = await archiveEntries();
    expect(entries).toContain('from-drive.html');
    expect(entries).not.toContain('from-checkout.html');
  });

  test('a Drive path as the argument matches the manifest block that declares apps/storefront', async () => {
    writeFile(join(mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    writeFileSync(join(repo, 'kortix.yaml'), ['apps:', '  storefront:', '    path: apps/storefront', '    type: static', '    labels: [site]', ''].join('\n'));
    const r = await runCli(['apps', 'deploy', join(mount, 'Apps', 'storefront'), '--no-wait']);
    expect(r.code).toBe(0);
    expect(calls.find((c) => c.method === 'POST' && c.path === `/v1/workspaces/${PROJECT}/apps`)?.body).toMatchObject({ slug: 'storefront' });
    // The block applied: its labels reached the App.
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ labels: ['site'] });
    expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/deployments'))).toBe(true);
  });

  test('a checkout path that does not exist names the Drive folder and the command that prints it', async () => {
    writeFile(join(mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', 'apps/storefront', '--slug', 'storefront', '--type', 'static', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(join(mount, 'Apps', 'storefront'));
    expect(r.stderr).toContain('kortix apps source storefront');
    expect(uploaded).toBeNull();
  });

  test('unflagged: apps/storefront in the checkout deploys as before', async () => {
    drives = [];
    writeFile(join(repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('from-checkout.html');
  });
});

describe('kortix apps launch on a flagged box', () => {
  test('the template files go to the Drive, kortix.yaml keeps path: apps/<slug>, and the next steps name the Drive folder', async () => {
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    expect(r.code).toBe(0);
    const dir = join(mount, 'Apps', 'pricewatch');
    for (const file of ['Dockerfile', 'runner.js', 'watch.js']) expect(existsSync(join(dir, file))).toBe(true);
    expect(existsSync(join(repo, 'apps', 'pricewatch'))).toBe(false);
    expect(readFileSync(join(repo, 'kortix.yaml'), 'utf8')).toContain('path: apps/pricewatch');
    expect(r.stdout).toContain(`wrote ${join(dir, 'watch.js')}`);
    expect(r.stdout).toContain(`kortix apps deploy ${dir}`);
    expect(r.stdout).not.toMatch(/(^|[\s'"])apps\/pricewatch/m);
  });

  test('a project folder the session may only read refuses before it writes anything', async () => {
    drives = [projectFolder(true)];
    const before = readFileSync(join(repo, 'kortix.yaml'), 'utf8');
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('read-only');
    expect(readFileSync(join(repo, 'kortix.yaml'), 'utf8')).toBe(before);
    expect(existsSync(join(mount, 'Apps', 'pricewatch'))).toBe(false);
  });

  test('unflagged: the files go to apps/<slug> in the checkout and the steps keep their relative paths', async () => {
    drives = [];
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    expect(r.code).toBe(0);
    expect(existsSync(join(repo, 'apps', 'pricewatch', 'watch.js'))).toBe(true);
    expect(r.stdout).toContain('wrote apps/pricewatch/watch.js');
    expect(r.stdout).toContain('kortix apps deploy apps/pricewatch');
  });
});
