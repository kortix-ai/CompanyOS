/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the config import of Config Volume Plan P3.2.
 *
 * - The first import saves ONE version whose tree equals the git config tree:
 *   same paths, same bytes (a binary file included), no file outside the
 *   config paths. Author `Import`, message `Import from git <sha>`.
 * - A second import makes zero Platinum writes and answers `already_imported`.
 * - After one file changes in git, the next import saves exactly that file.
 * - A config file deleted in git is refused (no removal until plan task P2.3).
 * - The flag `config_volume` on is refused with 409; a tree over the limit
 *   with 413 naming the batch script. Neither calls Platinum.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { seedProject } = await import('./helpers/integration-fixtures');
const { createPartialStoreFixture } = await import('../projects/git/__tests__/partial-store-fixture');
const { configVolumeName, findConfigVolume, readConfigTree, readConfigFileBytes, ConfigRemovesUnsupportedError } = await import('../projects/config-volume');
const { importWorkspaceConfigFromGit, configTreeHash, ConfigImportRefusedError, CONFIG_IMPORT_SCRIPT } = await import('../projects/config-volume/import');

// ─── fake Platinum: block volumes, one commit per upload ─────────────────────

const PT = 'https://api.platinum.test';
interface Commit { id: string; files: Map<string, Uint8Array>; on_behalf_of: unknown; message: string | null }
interface Volume { id: string; name: string; commits: Commit[] }
const volumes = new Map<string, Volume>();
const uploads = new Map<string, { vol: Volume; files: Array<{ path: string; blocks: string[] }>; said: Pick<Commit, 'on_behalf_of' | 'message'> }>();
const blocks = new Map<string, Uint8Array>();
let requests: string[] = [];
let plans: Array<{ files: Array<{ path: string; blocks: string[] }>; on_behalf_of?: unknown; message?: string }> = [];
let seq = 0;
const WRITE = /^(POST|PUT|DELETE) /;
const realFetch = globalThis.fetch;
const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };

const answer = (body: unknown, status = 200) => Response.json(body, { status });
const refuse = (status: number, code: string) => answer({ error: code, code }, status);
const headOf = (vol: Volume) => vol.commits.at(-1)!;

function platinum(method: string, url: URL, body: Uint8Array | string | undefined): Response {
  const parts = url.pathname.split('/').slice(3).map(decodeURIComponent); // after /v1/volumes
  const vol = volumes.get(parts[0]!) ?? [...volumes.values()].find((v) => v.id === parts[0]);
  const rest = parts.slice(1).join('/');
  if (method === 'PUT' && parts.length === 1) {
    if (vol) return answer({ id: vol.id, type: 'block', head_commit_id: headOf(vol).id });
    const created: Volume = { id: `vol_${++seq}`, name: parts[0]!, commits: [{ id: `vc_${++seq}`, files: new Map(), on_behalf_of: null, message: null }] };
    volumes.set(created.name, created);
    return answer({ id: created.id, type: 'block', head_commit_id: headOf(created).id }, 201);
  }
  if (!vol) return refuse(404, 'volume_not_found');
  const at = url.searchParams.get('at');
  const version = at ? vol.commits.find((c) => c.id === at) : headOf(vol);
  if (method === 'GET' && parts.length === 1) return answer({ id: vol.id, type: 'block', head_commit_id: headOf(vol).id });
  if (method === 'POST' && rest === 'files/upload') {
    const plan = JSON.parse(String(body)) as (typeof plans)[number];
    plans.push(plan);
    const id = `up_${++seq}`;
    uploads.set(id, { vol, files: plan.files, said: { on_behalf_of: plan.on_behalf_of ?? null, message: plan.message ?? null } });
    return answer({ upload_id: id, missing: [...new Set(plan.files.flatMap((f) => f.blocks))].filter((b) => !blocks.has(b)) });
  }
  if (method === 'PUT' && /^files\/upload\/[^/]+\/blocks\//.test(rest)) {
    blocks.set(parts[5]!, new Uint8Array(body as Uint8Array));
    return new Response(null, { status: 204 });
  }
  if (method === 'POST' && /^files\/upload\/[^/]+\/commit$/.test(rest)) {
    const upload = uploads.get(parts[3]!);
    if (!upload) return refuse(404, 'not_found');
    uploads.delete(parts[3]!);
    const files = new Map(headOf(vol).files);
    for (const f of upload.files) files.set(f.path, new Uint8Array(Buffer.concat(f.blocks.map((b) => blocks.get(b)!))));
    // Production Platinum makes a new commit also for bytes equal to the head.
    const c: Commit = { id: `vc_${++seq}`, files, ...upload.said };
    vol.commits.push(c);
    return answer({ commit_id: c.id, outcome: 'fast', head_commit_id: c.id });
  }
  if (!version) return refuse(404, 'commit_not_found');
  if (method === 'GET' && rest === 'files/content') {
    const bytes = version.files.get(url.searchParams.get('path')!);
    return bytes ? new Response(Buffer.from(bytes)) : refuse(404, 'path_not_found');
  }
  if (method === 'GET' && rest === 'files') {
    const entries = [...version.files].map(([path, b]) => ({ path, type: 'file', size: b.byteLength, mtime: 0 }));
    return answer({ entries, next_cursor: null });
  }
  return refuse(400, 'unhandled');
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-volume-import');
  config.PLATINUM_API_URL = PT;
  config.PLATINUM_API_KEY = 'pt_synthetic_config_import';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== PT) return realFetch(input, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push(`${method} ${url.pathname}`);
    return platinum(method, url, init?.body as Uint8Array | string | undefined);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  config.PLATINUM_API_URL = original.PLATINUM_API_URL;
  config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
  // The suite's database is its own (pnpm test -- --db-only): no row cleanup.
});

// ─── a workspace repository of 30 files ──────────────────────────────────────

/** Bytes that are not valid UTF-8: a text round trip would change them. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80, 0x9f]);

const CONFIG_FILES: Record<string, string | Buffer> = {
  'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: docs/prompts/writer.md\n',
  'AGENTS.md': '# Agents\n',
  'docs/prompts/writer.md': 'You write.\n',
  'skills/notes/SKILL.md': '# Notes\n',
  'skills/notes/logo.png': PNG,
  'workflows/nightly.yaml': 'steps: []\n',
  'tools/lookup.ts': 'export default {};\n',
  'triggers/daily.yaml': 'triggers: []\n',
  Dockerfile: 'FROM ubuntu:24.04\n',
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`agents/agent-${i}.md`, `Agent ${i}.\n`])),
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`skills/notes/ref-${i}.md`, `Reference ${i}.\n`])),
};
const OTHER_FILES: Record<string, string> = {
  'README.md': '# Workspace\n',
  'memory/notes.md': 'remember\n',
  'apps/site/index.html': '<p>site</p>\n',
  'docs/guide.md': 'not named by the manifest\n',
};

const fixtures: Array<{ cleanup(): Promise<void> }> = [];
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!.cleanup();
});

async function workspace(label: string, metadata?: Record<string, unknown>) {
  const p = await seedProject(label, metadata ? { metadata } : {});
  const repo = await createPartialStoreFixture({ ...CONFIG_FILES, ...OTHER_FILES }, { projectId: p.project_id });
  fixtures.push(repo);
  await db.update(projects).set({ repoUrl: repo.project.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml' }).where(eq(projects.projectId, p.project_id));
  return { projectId: p.project_id, repo };
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const treeOf = (files: Record<string, string | Buffer>) =>
  Object.entries(files).map(([path, c]) => {
    const bytes = typeof c === 'string' ? Buffer.from(c) : c;
    return { path, size: bytes.byteLength, sha256: sha256(bytes) };
  });
const writes = () => requests.filter((r) => WRITE.test(r));

async function volumeFiles(projectId: string): Promise<Record<string, Buffer>> {
  const cv = (await findConfigVolume(projectId))!;
  const out: Record<string, Buffer> = {};
  for (const e of await readConfigTree(cv)) out[e.path] = Buffer.from(await readConfigFileBytes(cv, e.path));
  return out;
}

describe('config import', () => {
  test('the first import saves one version equal to the git config tree; a re-run writes nothing; one change saves one file', async () => {
    const { projectId, repo } = await workspace('config-import-main');
    requests = [];
    plans = [];

    const first = await importWorkspaceConfigFromGit(projectId);
    const tip = (await import('node:child_process')).execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: repo.upstream }).toString().trim();
    const vol = volumes.get(configVolumeName(projectId))!;
    expect(first).toMatchObject({ status: 'imported', git_sha: tip, files: 25, changed_files: 25, manifest_parsed: true, version_id: headOf(vol).id });
    expect(first.tree_sha256).toBe(configTreeHash(treeOf(CONFIG_FILES)));
    // ONE version on top of the volume's creation, with author and message.
    expect(vol.commits).toHaveLength(2);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ on_behalf_of: { kind: 'system', id: 'import', label: 'Import' }, message: `Import from git ${tip}` });
    // Same paths, same bytes: the binary file too, and nothing outside the config paths.
    const onVolume = await volumeFiles(projectId);
    expect(Object.keys(onVolume).sort()).toEqual(Object.keys(CONFIG_FILES).sort());
    for (const [path, content] of Object.entries(CONFIG_FILES)) expect(onVolume[path]!.equals(typeof content === 'string' ? Buffer.from(content) : content)).toBe(true);
    // The Postgres head is the new version.
    expect((await findConfigVolume(projectId))!.head).toBe(first.version_id);

    requests = [];
    const second = await importWorkspaceConfigFromGit(projectId);
    expect(second).toMatchObject({ status: 'already_imported', version_id: first.version_id, changed_files: 0, tree_sha256: first.tree_sha256 });
    expect(writes()).toEqual([]);
    expect(vol.commits).toHaveLength(2);

    await repo.push({ 'agents/agent-3.md': 'Agent 3, changed.\n', 'README.md': '# Changed, not config\n' });
    requests = [];
    plans = [];
    const third = await importWorkspaceConfigFromGit(projectId);
    expect(third).toMatchObject({ status: 'imported', files: 25, changed_files: 1, changed_bytes: 'Agent 3, changed.\n'.length });
    expect(plans.map((p) => p.files.map((f) => f.path))).toEqual([['/agents/agent-3.md']]);
    expect(vol.commits).toHaveLength(3);
    expect((await volumeFiles(projectId))['agents/agent-3.md']!.toString()).toBe('Agent 3, changed.\n');
  });

  test('a config file deleted in git is refused: no removal until Platinum removes in the same commit', async () => {
    const { projectId, repo } = await workspace('config-import-delete');
    await importWorkspaceConfigFromGit(projectId);
    await repo.push({ 'workflows/nightly.yaml': null, 'agents/agent-0.md': 'Agent 0, changed.\n' });
    requests = [];
    const refused = await importWorkspaceConfigFromGit(projectId).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ConfigRemovesUnsupportedError);
    expect((refused as InstanceType<typeof ConfigRemovesUnsupportedError>).removes).toEqual(['workflows/nightly.yaml']);
    expect(writes()).toEqual([]);
  });

  test('the flag config_volume on is refused with 409 before any Platinum call', async () => {
    const { projectId } = await workspace('config-import-flag', { experimental: { config_volume: true } });
    requests = [];
    const refused = await importWorkspaceConfigFromGit(projectId).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ConfigImportRefusedError);
    expect(refused).toMatchObject({ code: 'config_volume_on', status: 409 });
    expect(requests).toEqual([]);
    expect(await findConfigVolume(projectId)).toBeNull();
  });

  test('a tree over the limit is refused with 413 naming the batch script, before any Platinum call', async () => {
    const { projectId } = await workspace('config-import-limit');
    requests = [];
    const refused = await importWorkspaceConfigFromGit(projectId, { maxFiles: 24 }).catch((err: unknown) => err);
    expect(refused).toMatchObject({ code: 'config_import_too_large', status: 413 });
    expect((refused as Error).message).toContain(`bun run ${CONFIG_IMPORT_SCRIPT} ${projectId}`);
    expect((refused as Error).message).toContain('25 files');
    expect(requests).toEqual([]);
    expect(await findConfigVolume(projectId)).toBeNull();
    // At the limit, the same tree imports.
    expect((await importWorkspaceConfigFromGit(projectId, { maxFiles: 25 })).status).toBe('imported');
  });

  test('an unknown project is refused with 404', async () => {
    const refused = await importWorkspaceConfigFromGit(crypto.randomUUID()).catch((err: unknown) => err);
    expect(refused).toMatchObject({ code: 'project_not_found', status: 404 });
  });
});
