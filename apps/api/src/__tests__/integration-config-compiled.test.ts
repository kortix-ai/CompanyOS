/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the compiled
 * config cache (`kortix.config_compiled`, the last-valid pointer on
 * `kortix.config_volumes`) and the path index (`kortix.config_version_paths`)
 * of config volumes (Config Volume Plan P3.3).
 *
 * - A valid version stores the manifest file and the verdict, and moves the
 *   last-valid pointer when it is the head.
 * - An invalid head keeps serving the last valid config, marked fallback with
 *   the head's issues; the pointer never moves to an invalid version, nor to
 *   a version that is not the head.
 * - Two replicas that compile one version at once store one row.
 * - A memo hit reads no row from Postgres.
 * - The path index pages newest first; rows go with the project.
 *
 * The fake Platinum serves files per version; no real sleep (the clock of the
 * path index is `setSystemTime`).
 */
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { createHash } from 'node:crypto';

const { and, eq } = await import('drizzle-orm');
const { configCompiled, configVersionPaths, projects } = await import('@kortix/db');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { seedProject } = await import('./helpers/integration-fixtures');
const { findConfigVolume } = await import('../projects/config-volume');
const { findConfigVolumeRow, insertConfigVolumeRow, moveConfigVolumeHead } = await import('../projects/config-volume/rows');
const { compileConfigVersion, readCompiledConfig, resetCompiledMemo } = await import('../projects/config-volume/compiled');
const { listVersionsOfPath, recordVersionPaths } = await import('../projects/config-volume/paths');
const { ConfigVersionInvalidError } = await import('../projects/config-source');
const { runWithContext } = await import('../lib/request-context');
const { stageSnapshot } = await import('../lib/server-timing');

const PT = 'https://api.platinum.test';
const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };
const realFetch = globalThis.fetch;

/** Fake Platinum: volume id → version id → path (with a leading `/`) → text. */
const volumes = new Map<string, Map<string, Map<string, string>>>();
let platinumCalls = 0;
/** Holds each file read until this many are in flight: a race between two replicas, with no timer. */
let readBarrier: { want: number; release: Array<() => void> } | null = null;

const refuse = (status: number, code: string) => Response.json({ error: code, code }, { status });

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-compiled');
  config.PLATINUM_API_URL = PT;
  config.PLATINUM_API_KEY = 'pt_synthetic_config_compiled';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== PT) return realFetch(input, init);
    platinumCalls++;
    const [, , , volumeId, ...rest] = url.pathname.split('/').map(decodeURIComponent); // /v1/volumes/<id>/…
    const versions = volumes.get(volumeId ?? '');
    if (!versions) return refuse(404, 'volume_not_found');
    const files = versions.get(url.searchParams.get('at') ?? '');
    if (!files) return refuse(404, 'commit_not_found');
    const path = url.searchParams.get('path') ?? '/';
    if ((init?.method ?? 'GET') === 'GET' && rest.join('/') === 'files/content') {
      const barrier = readBarrier;
      if (barrier) {
        await new Promise<void>((resolve) => {
          barrier.release.push(resolve);
          if (barrier.release.length >= barrier.want) for (const go of barrier.release) go();
        });
      }
      const text = files.get(path);
      return text === undefined ? refuse(404, 'path_not_found') : new Response(text);
    }
    if ((init?.method ?? 'GET') === 'GET' && rest.join('/') === 'files') {
      const under = path === '/' ? '/' : `${path}/`;
      const entries = [...files].filter(([p]) => p.startsWith(under)).map(([p, text]) => ({ path: p, type: 'file', size: Buffer.byteLength(text), mtime: 0 }));
      return Response.json({ entries, next_cursor: null });
    }
    return refuse(400, 'unhandled');
  }) as typeof fetch;
});

afterEach(() => {
  setSystemTime();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  config.PLATINUM_API_URL = original.PLATINUM_API_URL;
  config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
  // The suite's database is its own (pnpm test -- --db-only): no row cleanup.
});

const VALID = 'default_agent: worker\nagents:\n  worker:\n    mode: primary\n';
/** Valid YAML with a validation error (an unknown agent key): the version stays valid, the verdict names it. */
const WITH_ERROR = 'default_agent: worker\nagents:\n  worker:\n    mode: primary\n    model: 42\n';
const BROKEN = 'default_agent: worker\nagents:\n  worker: [unclosed\n';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** A workspace with a config volume whose versions hold `versions` (version id → path → text); the head is the last one. */
async function workspace(label: string, versions: Record<string, Record<string, string>>) {
  const p = await seedProject(label);
  const volumeId = `vol_${label.replace(/[^a-z0-9]/g, '')}`;
  volumes.set(volumeId, new Map(Object.entries(versions).map(([id, files]) => [id, new Map(Object.entries(files).map(([path, text]) => [`/${path}`, text]))])));
  const ids = Object.keys(versions);
  await insertConfigVolumeRow({ projectId: p.project_id, volumeId, headVersionId: ids.at(-1) ?? null, region: null });
  const cv = (await findConfigVolume(p.project_id))!;
  return { projectId: p.project_id, cv };
}

const lastValid = async (projectId: string) => (await findConfigVolumeRow(projectId))?.lastValidVersionId ?? null;
const compiledRows = async (projectId: string) => db.select().from(configCompiled).where(eq(configCompiled.projectId, projectId));

describe('config_compiled', () => {
  test('a valid version stores the manifest file and the verdict, and moves the last-valid pointer as the head', async () => {
    const { projectId, cv } = await workspace('cc-valid', { vc_1: { 'kortix.yaml': WITH_ERROR, 'agents/a.md': 'prompt' } });
    const row = await compileConfigVersion(cv, 'vc_1');
    expect(row).toMatchObject({ versionId: 'vc_1', valid: true, issues: [] });
    expect(row.compiled!.manifest).toEqual({
      path: 'kortix.yaml',
      content: WITH_ERROR,
      sha: sha256(WITH_ERROR),
      candidatePaths: ['kortix.yaml', 'kortix.yml'],
      commit: 'vc_1',
      rootContent: WITH_ERROR,
    });
    expect(row.compiled!.verdict!.valid).toBe(false);
    expect(row.compiled!.verdict!.issues).toContainEqual(expect.objectContaining({ path: 'agents.worker.model', severity: 'error' }));
    expect(await lastValid(projectId)).toBe('vc_1');

    // Postgres holds the same row: a replica with an empty memo reads it back.
    resetCompiledMemo();
    expect(await readCompiledConfig(projectId)).toEqual({ status: 'compiled', versionId: 'vc_1', compiled: row.compiled!, fallback: null });
    const [stored] = await compiledRows(projectId);
    // Stored once: the root text equals the content, so it is not kept twice.
    expect((stored!.compiled as { manifest: Record<string, unknown> }).manifest.rootContent).toBeUndefined();
  });

  test('a manifest with imports stores the merged document and every source file; a version with no manifest is a blank one', async () => {
    const { projectId, cv } = await workspace('cc-imports', {
      vc_1: {},
      vc_2: {
        'kortix.yaml': 'imports: [team]\ndefault_agent: worker\nagents:\n  worker:\n    mode: primary\n',
        'team/helpers.yaml': 'agents:\n  helper:\n    mode: subagent\n',
      },
    });
    expect(await compileConfigVersion(cv, 'vc_1')).toEqual({ versionId: 'vc_1', valid: true, compiled: { format: 1, manifest: null, verdict: null }, issues: [] });
    const row = await compileConfigVersion(cv, 'vc_2');
    const manifest = row.compiled!.manifest!;
    expect(row.valid).toBe(true);
    expect(manifest.content).toContain('helper:');
    expect(manifest.rootContent).not.toContain('helper:');
    expect(manifest.imports!.files.map((f) => f.path)).toEqual(['kortix.yaml', 'team/helpers.yaml']);
    expect(manifest.imports!.origins.agents).toEqual({ worker: 'kortix.yaml', helper: 'team/helpers.yaml' });
    resetCompiledMemo();
    const read = await readCompiledConfig(projectId, { at: 'vc_2' });
    expect(read).toEqual({ status: 'compiled', versionId: 'vc_2', compiled: row.compiled!, fallback: null });
  });

  test('an invalid head keeps serving the last valid config and reports its issues; the pointer never moves to it', async () => {
    const { projectId, cv } = await workspace('cc-fallback', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(projectId, 'vc_2', 'vc_1');
    const good = await compileConfigVersion(cv, 'vc_1');
    await moveConfigVolumeHead(projectId, 'vc_1', 'vc_2');

    const broken = await compileConfigVersion(cv, 'vc_2');
    expect(broken).toEqual({
      versionId: 'vc_2',
      valid: false,
      compiled: null,
      issues: [expect.objectContaining({ code: 'manifest_syntax', file: 'kortix.yaml', line: expect.any(Number) })],
    });
    expect(await lastValid(projectId)).toBe('vc_1');

    for (const memo of ['cold', 'warm']) {
      if (memo === 'cold') resetCompiledMemo();
      expect(await readCompiledConfig(projectId)).toEqual({
        status: 'compiled',
        versionId: 'vc_1',
        compiled: good.compiled!,
        fallback: { brokenVersionId: 'vc_2', issues: broken.issues },
      });
    }
    // An explicit version is served as it is: no fallback.
    expect(await readCompiledConfig(projectId, { at: 'vc_2' })).toEqual({ status: 'invalid', versionId: 'vc_2', issues: broken.issues });

    // A broken import is invalid too.
    const imports = await workspace('cc-bad-import', { vc_1: { 'kortix.yaml': 'imports: [missing.yaml]\n' } });
    const bad = await compileConfigVersion(imports.cv, 'vc_1');
    expect(bad.issues).toEqual([expect.objectContaining({ code: 'manifest_import', file: 'kortix.yaml' })]);
    expect(await lastValid(imports.projectId)).toBeNull();
  });

  test('an invalid head with no valid version before it reads as invalid', async () => {
    const { projectId, cv } = await workspace('cc-never-valid', { vc_1: { 'kortix.yaml': BROKEN } });
    const broken = await compileConfigVersion(cv, 'vc_1');
    expect(await lastValid(projectId)).toBeNull();
    resetCompiledMemo();
    expect(await readCompiledConfig(projectId)).toEqual({ status: 'invalid', versionId: 'vc_1', issues: broken.issues });
  });

  test('a version that is not the head stores its row and leaves the pointer; compiled again as the head, it moves the pointer with no Platinum read', async () => {
    const { projectId, cv } = await workspace('cc-not-head', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': BROKEN }, vc_3: { 'kortix.yaml': VALID } });
    await moveConfigVolumeHead(projectId, 'vc_3', 'vc_1');
    await compileConfigVersion(cv, 'vc_1');
    await moveConfigVolumeHead(projectId, 'vc_1', 'vc_2');

    await compileConfigVersion(cv, 'vc_3');
    expect((await compiledRows(projectId)).map((r) => [r.versionId, r.valid]).sort()).toEqual([['vc_1', true], ['vc_3', true]]);
    expect(await lastValid(projectId)).toBe('vc_1');
    expect(await readCompiledConfig(projectId)).toEqual({ status: 'uncompiled', versionId: 'vc_2' });

    await moveConfigVolumeHead(projectId, 'vc_2', 'vc_3');
    const before = platinumCalls;
    await compileConfigVersion(cv, 'vc_3');
    expect(platinumCalls).toBe(before);
    expect(await lastValid(projectId)).toBe('vc_3');
  });

  test('two replicas that compile one version at once store one row, with no error', async () => {
    const { projectId, cv } = await workspace('cc-race', { vc_1: { 'kortix.yaml': VALID } });
    resetCompiledMemo();
    const before = platinumCalls;
    // Both reads are in flight before either answers: both replicas missed the row.
    readBarrier = { want: 2, release: [] };
    const [a, b] = await Promise.all([compileConfigVersion(cv, 'vc_1'), compileConfigVersion({ ...cv }, 'vc_1')]).finally(() => {
      readBarrier = null;
    });
    expect(platinumCalls - before).toBe(2);
    expect(a).toEqual(b);
    expect(await compiledRows(projectId)).toHaveLength(1);
    expect(await lastValid(projectId)).toBe('vc_1');
  });

  test('a memo hit reads no row from Postgres; a head read costs one query', async () => {
    const { projectId, cv } = await workspace('cc-memo', { vc_1: { 'kortix.yaml': VALID } });
    await compileConfigVersion(cv, 'vc_1');
    resetCompiledMemo();
    const queries = (read: () => Promise<unknown>) =>
      runWithContext('GET', '/test/config-compiled', async () => {
        await read();
        return stageSnapshot().db?.count ?? 0;
      });
    expect(await queries(() => readCompiledConfig(projectId, { at: 'vc_1' }))).toBe(1);
    expect(await queries(() => readCompiledConfig(projectId, { at: 'vc_1' }))).toBe(0);
    expect(await readCompiledConfig(projectId, { at: 'vc_1' })).toMatchObject({ status: 'compiled', versionId: 'vc_1' });
    // The head pointers are one query; the row is a memo hit.
    expect(await queries(() => readCompiledConfig(projectId))).toBe(1);
  });

  test('a version the volume does not know stores nothing', async () => {
    const { projectId, cv } = await workspace('cc-unknown', { vc_1: { 'kortix.yaml': VALID } });
    expect(await compileConfigVersion(cv, 'vc_nope').catch((e: unknown) => e)).toBeInstanceOf(ConfigVersionInvalidError);
    expect(await compiledRows(projectId)).toEqual([]);
  });
});

describe('config_version_paths', () => {
  const person = { kind: 'person' as const, id: 'user-1', label: 'Example User' };
  const system = { kind: 'system' as const, id: null, label: 'Import' };

  test('the versions of a path page newest first, with the author as three values', async () => {
    const p = await seedProject('cvp-pages');
    const at = (minute: number) => setSystemTime(new Date(Date.UTC(2026, 11, 2, 12, minute)));
    at(0);
    await recordVersionPaths(p.project_id, 'vc_1', ['kortix.yaml', 'agents/a.md'], system, 'Import from git 0123abc');
    for (let i = 2; i <= 5; i++) {
      at(i);
      await recordVersionPaths(p.project_id, `vc_${i}`, i === 4 ? ['agents/b.md'] : ['./agents/a.md'], person, `Edit ${i}`);
    }
    // A second record of one version adds nothing and keeps its time.
    at(9);
    await recordVersionPaths(p.project_id, 'vc_5', ['agents/a.md'], person, 'Edit 5 again');

    const page1 = await listVersionsOfPath(p.project_id, 'agents/a.md', { limit: 2 });
    expect(page1).toEqual([
      { versionId: 'vc_5', path: 'agents/a.md', author: person, message: 'Edit 5', createdAt: '2026-12-02T12:05:00.000Z' },
      { versionId: 'vc_3', path: 'agents/a.md', author: person, message: 'Edit 3', createdAt: '2026-12-02T12:03:00.000Z' },
    ]);
    const page2 = await listVersionsOfPath(p.project_id, 'agents/a.md', { limit: 2, before: page1.at(-1)!.versionId });
    expect(page2.map((c) => c.versionId)).toEqual(['vc_2', 'vc_1']);
    expect(page2[1]!.author).toEqual(system);
    expect(await listVersionsOfPath(p.project_id, 'agents/a.md', { limit: 2, before: 'vc_1' })).toEqual([]);
    // `before` may name a version that did not change this path.
    expect((await listVersionsOfPath(p.project_id, 'agents/a.md', { before: 'vc_4' })).map((c) => c.versionId)).toEqual(['vc_3', 'vc_2', 'vc_1']);
    expect(await listVersionsOfPath(p.project_id, 'agents/a.md', { before: 'vc_unknown' })).toEqual([]);
  });

  test('deleting the workspace deletes its compiled rows and its path index', async () => {
    const { projectId, cv } = await workspace('cc-cascade', { vc_1: { 'kortix.yaml': VALID } });
    await compileConfigVersion(cv, 'vc_1');
    await recordVersionPaths(projectId, 'vc_1', ['kortix.yaml'], person, 'First');
    expect(await compiledRows(projectId)).toHaveLength(1);
    await db.delete(projects).where(eq(projects.projectId, projectId));
    expect(await compiledRows(projectId)).toEqual([]);
    expect(await db.select().from(configVersionPaths).where(and(eq(configVersionPaths.projectId, projectId)))).toEqual([]);
  });
});
