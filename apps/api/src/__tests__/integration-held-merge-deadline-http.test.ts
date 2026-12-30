/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the merge of a held config change that outlasts the request deadline. The
 * storage service holds the save open while a fake clock passes the deadline.
 *
 * - The caller hears that the merge still runs (409 `CR_HELD_MERGE_BUSY`),
 *   never a 503, and the request reads `open` with `merging`.
 * - A second merge starts no second save.
 * - The request reads `merged` only once the save landed and is recorded.
 * - A save that fails after the answer leaves the request open, unclaimed and
 *   with its files: the next merge lands it.
 * - What a merge spent its time on before the save: with `path_access` on it
 *   reads every module the config's tools load, once each and not one by one.
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { settledOnFakeClock, untilOnFakeClock } = await import('./helpers/fake-clock');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const requestDeadline = await import('../middleware/request-deadline');

const REQUEST_DEADLINE_MS = 25_000;
const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldd-' });

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-held-merge-deadline-http.test.ts');
  fake.install();
});
afterEach(() => {
  jest.useRealTimers();
  fake.clearFaults();
});
afterAll(() => {
  fake.uninstall();
  fx.remove();
});

/** A workspace with one open held change that makes `narrow` the default agent. */
async function heldChange() {
  const { w, writers } = await fx.served();
  const held = await call(fx.as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
  expect(held.status).toBe(202);
  return { w, crId: (held.body.change_request as { cr_id: string }).cr_id };
}

const merge = (w: Workspace, crId: string) => call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
const read = async (w: Workspace, crId: string) => (await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}`))).body.change_request as { status: string; merging?: boolean };

/** Merge `crId` while the storage service holds its upload, and pass the request deadline. */
async function mergePastDeadline(w: Workspace, crId: string) {
  const volumeId = [...fake.volumes].find(([, versions]) => versions === fx.volumeOf(w))![0];
  jest.useFakeTimers();
  const gate = fake.gate(/^other /, { volume: volumeId, method: 'POST' });
  const first = merge(w, crId);
  await untilOnFakeClock(() => gate.pending() === 1);
  jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
  return { gate, answered: await settledOnFakeClock(first) };
}

/** Read `crId` until its merge no longer runs. */
async function settled(w: Workspace, crId: string) {
  for (;;) {
    const cr = await settledOnFakeClock(read(w, crId));
    if (!cr.merging) return cr;
  }
}

describe('a held merge that outlasts the request deadline', () => {
  test('the caller hears it still runs, a second merge starts no second save, and the request reads merged only once the save is recorded', async () => {
    const { w, crId } = await heldChange();
    const base = fx.headOf(w);
    const mark = fake.writes.length;
    const { gate, answered } = await mergePastDeadline(w, crId);
    try {
      expect(answered).toMatchObject({ status: 409, body: { code: 'CR_HELD_MERGE_BUSY' } });
      expect(String(answered.body.error)).toContain('still merging');
      expect(await settledOnFakeClock(read(w, crId))).toMatchObject({ status: 'open', merging: true });

      expect(await settledOnFakeClock(merge(w, crId))).toMatchObject({ status: 409, body: { code: 'CR_HELD_MERGE_BUSY' } });
      expect(gate.pending()).toBe(1);
      expect(fx.headOf(w)).toBe(base);
    } finally {
      gate.release();
    }
    const cr = await settled(w, crId);
    expect(cr.status).toBe('merged');
    expect(cr.merging).toBeUndefined();
    expect(fx.commitsSince(mark).map((x) => x.outcome)).toEqual(['fast']);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('default_agent: narrow');
  });

  test('the save fails after the answer: the request reads open and no longer merging, keeps its files, and the next merge lands it', async () => {
    const { w, crId } = await heldChange();
    const base = fx.headOf(w);
    const { gate, answered } = await mergePastDeadline(w, crId);
    expect(answered).toMatchObject({ status: 409, body: { code: 'CR_HELD_MERGE_BUSY' } });
    fake.inject(/^other /, 403, 'synthetic_refusal');
    gate.release();
    const cr = await settled(w, crId);
    expect(cr.status).toBe('open');
    expect(fx.headOf(w)).toBe(base);
    expect(await fx.heldFiles(crId)).toHaveLength(1);

    jest.useRealTimers();
    expect((await merge(w, crId)).status).toBe(200);
    expect((await read(w, crId)).status).toBe('merged');
  });

  test('the deadline answered before the merge began: nothing starts, the request stays open and unclaimed', async () => {
    const { w, crId } = await heldChange();
    const mark = fake.writes.length;
    const claimed = spyOn(requestDeadline, 'claimRequestAnswer').mockReturnValue(false);
    try {
      expect(await merge(w, crId)).toMatchObject({ status: 503, body: { code: 'request_deadline' } });
    } finally {
      claimed.mockRestore();
    }
    expect(fake.writes.slice(mark)).toEqual([]);
    expect(await read(w, crId)).toMatchObject({ status: 'open' });
    expect((await merge(w, crId)).status).toBe(200);
  });
});

describe('the reads of a held merge with path_access on', () => {
  test('the modules of 12 tools and the one they share are read once each, 8 at once', async () => {
    const tools = Array.from({ length: 12 }, (_, i) => `tool_${i}`);
    const modules = Object.fromEntries(tools.map((name, i) => [`tools/${name}/main.ts`, `import { shared } from '../lib/shared';\nexport default shared(${i});\n`]));
    const roster = `${ROSTER}tools:\n${tools.map((name) => `  ${name}: tools/${name}/main.ts\n`).join('')}`;
    const { w, writers } = await fx.served({}, { ...modules, 'tools/lib/shared.ts': 'export const shared = (n: number) => n;\n' }, roster);
    const held = await call(fx.as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(held).toMatchObject({ status: 202 });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    // Held before the flag went on: it has no revision to name.
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, path_access: true } } })
      .where(eq(projects.projectId, w.projectId));

    fake.slow = true;
    fake.resetInFlight();
    const mark = fake.calls.length;
    // Measured at the commit: the steps after a save read the tools too.
    let calls: string[] = [];
    let most = 0;
    fake.beforeCommit = () => {
      calls = fake.calls.slice(mark);
      most = fake.maxInFlight;
    };
    try {
      expect(await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).toMatchObject({ status: 200 });
    } finally {
      fake.slow = false;
      fake.beforeCommit = null;
    }
    const read = calls.filter((name) => /^content \/tools\//.test(name));
    expect(read.sort()).toEqual([...tools.map((name) => `content /tools/${name}/main.ts`), 'content /tools/lib/shared.ts'].sort());
    // 8 reads, and a listing the walk asks for meanwhile.
    expect(most).toBeGreaterThanOrEqual(8);
  });
});
