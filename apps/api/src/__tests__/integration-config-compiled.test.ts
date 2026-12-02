/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the rules of
 * the compiled config cache of config volumes (Config Volume Plan P3.3).
 *
 * - A valid version serves its manifest; a row loaded from Postgres derives
 *   the same value as the compile returned, key order included.
 * - An invalid head serves the last valid version, marked fallback with the
 *   head's issues; the pointer never moves to an invalid version or off the
 *   head, a head read repairs it, and a missing or invalid last-valid row
 *   answers `uncompiled` or `invalid`.
 * - One row per version when two compiles race; one compile per version on a
 *   replica; a memo hit reads nothing; old rows are pruned.
 *
 * The record (encodings, record misses, 404s, legacy formats, the size bound)
 * is covered by integration-config-compiled-source.test.ts. No real sleep:
 * the prune takes `now`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { and, eq, sql } = await import('drizzle-orm');
const { configCompiled } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { findConfigVolumeRow, moveConfigVolumeHead } = await import('../projects/config-volume/rows');
const { compileConfigVersion, readCompiledConfig, resetCompiledMemo } = await import('../projects/config-volume/compiled');
const { runWithContext } = await import('../lib/request-context');
const { stageSnapshot } = await import('../lib/server-timing');

const fake = fakePlatinum();
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-compiled');
  fake.install();
});
afterAll(() => fake.uninstall());

const M = { manifestPath: 'kortix.yaml' };
const VALID = 'default_agent: worker\nagents:\n  worker:\n    mode: primary\n';
const BROKEN = 'default_agent: worker\nagents:\n  worker: [unclosed\n';
const lastValid = async (projectId: string) => (await findConfigVolumeRow(projectId))?.lastValidVersionId ?? null;
const rowIds = async (projectId: string) =>
  (await db.select({ v: configCompiled.versionId }).from(configCompiled).where(eq(configCompiled.projectId, projectId))).map((r) => r.v).sort();
const queries = (read: () => Promise<unknown>) =>
  runWithContext('GET', '/test/config-compiled', async () => {
    await read();
    return stageSnapshot().db?.count ?? 0;
  });

describe('config_compiled', () => {
  test('a valid version serves its manifest file; a row loaded from Postgres derives the same value, key order included', async () => {
    const files = {
      'kortix.yaml': 'imports: [team]\ndefault_agent: worker\nagents:\n  worker:\n    mode: primary\n',
      // Keys out of order, `.inf` and `.nan`: what jsonb would have reordered or nulled.
      'team/helpers.yaml': 'triggers: []\nagents:\n  zeta:\n    mode: subagent\n    model: x/y\n  qa:\n    skills: "*"\n    mode: subagent\n    temperature: .inf\n    top_p: .nan\n',
    };
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-valid', { vc_1: files });
    const row = await compileConfigVersion(cv, 'vc_1', M);
    expect(row).toMatchObject({ versionId: 'vc_1', valid: true, issues: [] });
    const manifest = row.manifest!;
    expect(manifest).toMatchObject({ path: 'kortix.yaml', candidatePaths: ['kortix.yaml', 'kortix.yml'], commit: 'vc_1', rootContent: files['kortix.yaml'] });
    expect(manifest.sha).toBe(new Bun.CryptoHasher('sha256').update(files['kortix.yaml']).digest('hex'));
    expect(manifest.imports!.files.map((f) => f.path)).toEqual(['kortix.yaml', 'team/helpers.yaml']);
    expect(Object.keys(manifest.imports!.files[1]!.raw)).toEqual(['triggers', 'agents']);
    expect(await lastValid(projectId)).toBe('vc_1');

    resetCompiledMemo();
    const read = await readCompiledConfig(projectId, M);
    expect(read).toMatchObject({ status: 'compiled', versionId: 'vc_1', fallback: null });
    expect(JSON.stringify(read!.status === 'compiled' ? read!.manifest : null)).toBe(JSON.stringify(manifest));
    const qa = (read as { manifest: typeof manifest }).manifest.imports!.files[1]!.raw.agents as Record<string, Record<string, unknown>>;
    expect([qa.qa!.temperature, Number.isNaN(qa.qa!.top_p)]).toEqual([Infinity, true]);
  });

  test('an invalid head keeps serving the last valid config and reports its issues; an explicit version shows its broken file', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-fallback', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(projectId, 'vc_2', 'vc_1');
    const good = await compileConfigVersion(cv, 'vc_1', M);
    await moveConfigVolumeHead(projectId, 'vc_1', 'vc_2');
    const broken = await compileConfigVersion(cv, 'vc_2', M);
    expect(broken).toMatchObject({ versionId: 'vc_2', valid: false, issues: [{ code: 'manifest_syntax', file: 'kortix.yaml', line: expect.any(Number) }] });
    expect(await lastValid(projectId)).toBe('vc_1');
    for (const cold of [true, false]) {
      if (cold) resetCompiledMemo();
      expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'compiled', versionId: 'vc_1', manifest: good.manifest, fallback: { brokenVersionId: 'vc_2', issues: broken.issues } });
    }
    const at = await readCompiledConfig(projectId, { ...M, at: 'vc_2' });
    expect(at).toMatchObject({ status: 'invalid', versionId: 'vc_2', issues: broken.issues, manifest: { path: 'kortix.yaml', content: BROKEN, rootContent: BROKEN } });

    const never = await workspaceWithVolume(fake, 'cc-never-valid', { vc_1: { 'kortix.yaml': BROKEN } });
    await compileConfigVersion(never.cv, 'vc_1', M);
    expect(await readCompiledConfig(never.projectId, M)).toMatchObject({ status: 'invalid', versionId: 'vc_1' });
  });

  test('a head read moves a pointer that lags a valid head (walk c); a version compiled after a newer head never moves it (walk b)', async () => {
    // (c) The row of vc_2 is stored, the pointer did not move (a stop before the UPDATE).
    const c = await workspaceWithVolume(fake, 'cc-walk-c', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': `${VALID}# v2\n` }, vc_3: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(c.projectId, 'vc_3', 'vc_1');
    await compileConfigVersion(c.cv, 'vc_1', M);
    await compileConfigVersion(c.cv, 'vc_2', M); // not the head yet: the pointer stays
    await moveConfigVolumeHead(c.projectId, 'vc_1', 'vc_2');
    expect(await lastValid(c.projectId)).toBe('vc_1');
    resetCompiledMemo();
    expect(await readCompiledConfig(c.projectId, M)).toMatchObject({ status: 'compiled', versionId: 'vc_2' });
    expect(await lastValid(c.projectId)).toBe('vc_2');
    await moveConfigVolumeHead(c.projectId, 'vc_2', 'vc_3');
    await compileConfigVersion(c.cv, 'vc_3', M);
    expect(await readCompiledConfig(c.projectId, M)).toMatchObject({ status: 'compiled', versionId: 'vc_2', fallback: { brokenVersionId: 'vc_3' } });

    // (b) vc_2 compiles after vc_3 became the head: the rule P4.1 keeps (compile before publish) is broken, the pointer stays at vc_1.
    const b = await workspaceWithVolume(fake, 'cc-walk-b', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': `${VALID}# v2\n` }, vc_3: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(b.projectId, 'vc_3', 'vc_1');
    await compileConfigVersion(b.cv, 'vc_1', M);
    await moveConfigVolumeHead(b.projectId, 'vc_1', 'vc_3');
    await compileConfigVersion(b.cv, 'vc_2', M);
    await compileConfigVersion(b.cv, 'vc_3', M);
    expect(await lastValid(b.projectId)).toBe('vc_1');
    expect(await readCompiledConfig(b.projectId, M)).toMatchObject({ status: 'compiled', versionId: 'vc_1', fallback: { brokenVersionId: 'vc_3' } });
  });

  test('an invalid head with a missing last-valid row answers uncompiled for that row; with a last-valid version that is not valid, invalid', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-missing-last', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(projectId, 'vc_2', 'vc_1');
    await compileConfigVersion(cv, 'vc_1', M);
    await moveConfigVolumeHead(projectId, 'vc_1', 'vc_2');
    await compileConfigVersion(cv, 'vc_2', M);
    await db.delete(configCompiled).where(and(eq(configCompiled.projectId, projectId), eq(configCompiled.versionId, 'vc_1')));
    resetCompiledMemo();
    expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'uncompiled', versionId: 'vc_1' });
    await compileConfigVersion(cv, 'vc_1', M);
    expect(await readCompiledConfig(projectId, M)).toMatchObject({ status: 'compiled', versionId: 'vc_1', fallback: { brokenVersionId: 'vc_2' } });

    // A pointer written by other code names a version the running code finds not valid.
    const w = await workspaceWithVolume(fake, 'cc-invalid-last', { vc_1: { 'kortix.yaml': BROKEN }, vc_2: { 'kortix.yaml': `${BROKEN}# 2\n` } });
    await compileConfigVersion(w.cv, 'vc_1', M);
    const head = await compileConfigVersion(w.cv, 'vc_2', M);
    await db.execute(sql`update kortix.config_volumes set last_valid_version_id = 'vc_1' where project_id = ${w.projectId}`);
    expect(await readCompiledConfig(w.projectId, M)).toMatchObject({ status: 'invalid', versionId: 'vc_2', issues: head.issues });
  });

  test('a version that is not the head stores its row and leaves the pointer; compiled again as the head, it moves it with no Platinum read', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-not-head', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': BROKEN }, vc_3: { 'kortix.yaml': VALID } });
    await moveConfigVolumeHead(projectId, 'vc_3', 'vc_1');
    await compileConfigVersion(cv, 'vc_1', M);
    await moveConfigVolumeHead(projectId, 'vc_1', 'vc_2');
    await compileConfigVersion(cv, 'vc_3', M);
    expect(await rowIds(projectId)).toEqual(['vc_1', 'vc_3']);
    expect(await lastValid(projectId)).toBe('vc_1');
    expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'uncompiled', versionId: 'vc_2' });
    await moveConfigVolumeHead(projectId, 'vc_2', 'vc_3');
    const before = fake.calls.length;
    await compileConfigVersion(cv, 'vc_3', M);
    expect(fake.calls.length).toBe(before);
    expect(await lastValid(projectId)).toBe('vc_3');
  });

  test('two compiles of one version that race (two replicas) store one row; ten on one replica share one compile', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-race', { vc_1: { 'kortix.yaml': VALID } });
    // Two memo keys (manifest paths `kortix.yaml` and `kortix.yml` name the same candidates): two compiles in flight, as on two replicas.
    const gate = fake.gate();
    const both = Promise.all([compileConfigVersion(cv, 'vc_1', M), compileConfigVersion(cv, 'vc_1', { manifestPath: 'kortix.yml' })]);
    while (gate.pending() < 2) await db.execute(sql`select 1`);
    gate.release();
    const [a, b] = await both;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(await rowIds(projectId)).toEqual(['vc_1']);

    const herd = await workspaceWithVolume(fake, 'cc-herd', { vc_1: { 'kortix.yaml': 'imports: [parts]\ndefault_agent: worker\n', 'parts/a.yaml': 'agents:\n  a:\n    mode: primary\n' } });
    const start = fake.calls.length;
    const held = fake.gate();
    const ten = Promise.all(Array.from({ length: 10 }, () => compileConfigVersion(herd.cv, 'vc_1', M)));
    // Let every caller run as far as it can: without one shared compile each would reach Platinum here.
    for (let i = 0; i < 20; i++) await db.execute(sql`select 1`);
    held.release();
    await ten;
    // One compile: the root listing, kortix.yaml, the listing of parts/, parts/a.yaml.
    expect(fake.calls.slice(start)).toEqual(['list /', 'content /kortix.yaml', 'list /parts', 'content /parts/a.yaml']);
  });

  test('a memo hit reads no row; the memo keeps the most recently read versions; a served value cannot be edited', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-memo', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': `${VALID}# 2\n` }, vc_3: { 'kortix.yaml': `${VALID}# 3\n` } });
    for (const v of ['vc_1', 'vc_2', 'vc_3']) await compileConfigVersion(cv, v, M);
    resetCompiledMemo({ entries: 2 });
    const at = (v: string) => queries(() => readCompiledConfig(projectId, { ...M, at: v }));
    expect(await at('vc_1')).toBe(1);
    expect(await at('vc_1')).toBe(0);
    expect(await at('vc_2')).toBe(1);
    expect(await at('vc_1')).toBe(0); // vc_1 is now the most recently read
    expect(await at('vc_3')).toBe(1); // evicts vc_2, the least recently read
    expect(await at('vc_1')).toBe(0);
    expect(await at('vc_2')).toBe(1);
    // The head (vc_3) left the memo; once read again, a head read costs the pointers query only.
    expect(await at('vc_3')).toBe(1);
    expect(await queries(() => readCompiledConfig(projectId, M))).toBe(1);

    const read = await readCompiledConfig(projectId, { ...M, at: 'vc_1' });
    const manifest = (read as { manifest: { content: string; candidatePaths: string[] } }).manifest;
    expect(() => {
      manifest.content = 'edited';
    }).toThrow(TypeError);
    expect(() => manifest.candidatePaths.push('x')).toThrow(TypeError);
    resetCompiledMemo();
  });

  test('a compile prunes the rows older than 7 days that are neither the head nor the last valid version', async () => {
    const day = (n: number) => ({ ...M, now: new Date(Date.UTC(2026, 11, 1 + n)) });
    const w = await workspaceWithVolume(fake, 'cc-prune-2', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(w.projectId, 'vc_2', 'vc_1');
    await compileConfigVersion(w.cv, 'vc_1', day(0));
    await moveConfigVolumeHead(w.projectId, 'vc_1', 'vc_2');
    await compileConfigVersion(w.cv, 'vc_2', day(30)); // vc_1 is 30 days old but the last valid version
    expect(await rowIds(w.projectId)).toEqual(['vc_1', 'vc_2']);
    expect(await readCompiledConfig(w.projectId, M)).toMatchObject({ status: 'compiled', versionId: 'vc_1' });

    const p = await workspaceWithVolume(fake, 'cc-prune-3', { vc_1: { 'kortix.yaml': VALID }, vc_2: { 'kortix.yaml': `${VALID}# 2\n` }, vc_3: { 'kortix.yaml': `${VALID}# 3\n` } });
    await moveConfigVolumeHead(p.projectId, 'vc_3', 'vc_1');
    await compileConfigVersion(p.cv, 'vc_1', day(0));
    await moveConfigVolumeHead(p.projectId, 'vc_1', 'vc_2');
    await compileConfigVersion(p.cv, 'vc_2', day(0));
    await moveConfigVolumeHead(p.projectId, 'vc_2', 'vc_3');
    await compileConfigVersion(p.cv, 'vc_3', day(8));
    // vc_1: 8 days, neither head (vc_3) nor last valid (vc_2 when the prune ran): gone. vc_2 is as old and stays.
    expect(await rowIds(p.projectId)).toEqual(['vc_2', 'vc_3']);
    resetCompiledMemo();
    expect(await readCompiledConfig(p.projectId, { ...M, at: 'vc_1' })).toEqual({ status: 'uncompiled', versionId: 'vc_1' });
  });

  test('a version the volume does not know stores nothing', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-unknown', { vc_1: { 'kortix.yaml': VALID } });
    const err = await compileConfigVersion(cv, 'vc_nope', M).catch((e: unknown) => e);
    expect((err as Error).name).toBe('ConfigVersionInvalidError');
    expect(await rowIds(projectId)).toEqual([]);
  });
});
