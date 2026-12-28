/**
 * Session search reads each session's stored record once
 * (`searchMatchSql`). It must find what a separate read of every field finds,
 * whatever shape a record has, and skip a value that is not an object.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accounts, projects, projectSessions } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { loadProjectSessionInventory } from './session-list';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const userId = crypto.randomUUID();

// Session name: its stored record.
const records: Record<string, unknown> = {
  custom: { custom_name: 'Needle by hand', name: 'x' },
  auto: { name: 'the NEEDLE auto' },
  prompt: { first_prompt: 'find a needle here' },
  source: { source: 'trigger:needle-daily' },
  conversation: { runtime_sessions: [{ title: 'other' }, { title: 'Needle talk' }] },
  // Shapes no code writes today. A row like this must not fail everyone's search;
  // a name that is not text is dropped again by `sessionRowMatchesSearch`.
  number: { name: 12345 },
  nested: { name: { text: 'needle' } },
  empty: { name: null, first_prompt: null, runtime_sessions: 'needle' },
  otherKey: { initial_context: 'needle in the context is not searched' },
  list: [{ name: 'needle' }],
  text: 'needle',
  nothing: null,
  child: { name: 'needle child' },
  plain: {},
};
const ids = new Map(Object.keys(records).map((name) => [name, crypto.randomUUID() as string]));

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'Session search test' });
  await db.insert(projects).values({ projectId, accountId, name: 'Synthetic', repoUrl: 'https://example.test/search.git' });
  await db.insert(projectSessions).values([...ids].map(([name, sessionId], n) => ({
    sessionId, accountId, projectId, branchName: sessionId, createdBy: userId, updatedAt: new Date(Date.UTC(2026, 10, 1, 0, -n)),
    metadata: sql`${JSON.stringify(records[name])}::text::jsonb`,
    ...(name === 'child' ? { parentSessionId: ids.get('plain')! } : {}),
  })));
  await db.update(projectSessions).set({ metadata: null }).where(eq(projectSessions.sessionId, ids.get('nothing')!));
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

async function search(q: string, parent?: 'root') {
  const { items } = await loadProjectSessionInventory({
    accountId, projectId, userId, scope: 'visible', boundCredentialSessionId: null, agentPrincipal: false, canListSessions: false,
    probeManageCapability: async () => false, limit: 50, cursor: null, filter: { q, parent: parent ?? null },
  });
  const names = new Map([...ids].map(([name, id]) => [id, name]));
  return items.map(({ row }) => names.get(row.sessionId));
}

test('finds every searched field, and no other text of the record', async () => {
  expect(await search('needle')).toEqual(['custom', 'auto', 'prompt', 'source', 'conversation', 'child']);
  expect(await search('1234')).toEqual([]);
  expect(await search('needle in the context')).toEqual([]);
  expect(await search('100%')).toEqual([]);
});

test('a root row is found through its child', async () => {
  expect(await search('needle', 'root')).toEqual(['custom', 'auto', 'prompt', 'source', 'conversation', 'plain']);
});

test('a session without a record is still found by its columns', async () => {
  for (const name of ['nothing', 'text', 'list']) expect(await search(ids.get(name)!)).toEqual([name]);
});

test('stores only searchable metadata and keeps direct database updates searchable', async () => {
  const id = ids.get('plain');
  const payload = { custom_name: 'projection-before', initial_context: 'x'.repeat(100_000), runtime_sessions: [{ title: 'runtime-before', messages: 'x'.repeat(100_000) }] };
  await db.update(projectSessions).set({ metadata: payload }).where(eq(projectSessions.sessionId, id!));
  const read = () => db.execute(sql`select search_metadata from kortix.project_sessions where session_id = ${id}`);
  expect((await read())[0]?.search_metadata).toEqual({ custom_name: 'projection-before', runtime_sessions: [{ title: 'runtime-before' }] });
  expect(await search('projection-before')).toEqual(['plain']);
  await db.execute(sql`update kortix.project_sessions set metadata = jsonb_set(metadata, '{custom_name}', '"projection-after"') where session_id = ${id}`);
  expect(await search('projection-before')).toEqual([]);
  expect(await search('projection-after')).toEqual(['plain']);
  await db.update(projectSessions).set({ metadata: {} }).where(eq(projectSessions.sessionId, id!));
  expect((await read())[0]?.search_metadata).toEqual({});
});

test('projection preserves SQL field values, literal wildcards and field boundaries', async () => {
  const id = ids.get('plain')!;
  for (const metadata of [null, [], 'text', 1, { name: { nested: 'value' }, custom_name: ['a', 'b'], runtime_sessions: [null, 1, { title: ['x', 'y'] }] }]) {
    const [row] = await db.execute(sql`select
      kortix.session_search_metadata(${JSON.stringify(metadata)}::jsonb) as projection`);
    expect(row?.projection).toBeDefined();
  }
  await db.update(projectSessions).set({ metadata: { custom_name: 'literal 100%_end', name: 'boundary-one', source: 'boundary-two' } }).where(eq(projectSessions.sessionId, id));
  expect(await search('100%_end')).toEqual(['plain']);
  expect(await search('oneboundary')).toEqual([]);
  expect(await search('100ZZend')).toEqual([]);
});

test('compact projection avoids reading unrelated large toasted values', async () => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`create temporary table search_projection_benchmark (metadata jsonb, search_metadata jsonb) on commit drop`);
    await tx.execute(sql`insert into search_projection_benchmark
      select m, kortix.session_search_metadata(m) from (
        select jsonb_build_object('name', 'benchmark-title', 'initial_context',
          (select string_agg(md5(n::text), '') from generate_series(1, 8192) n) || s::text) as m
        from generate_series(1, 200) s
      ) input`);
    const timings: Record<string, number[]> = { metadata: [], search_metadata: [] };
    for (let run = 0; run < 3; run++) {
      for (const column of ['metadata', 'search_metadata'] as const) {
        const start = performance.now();
        const [row] = await tx.execute(sql`select count(*)::int as n from search_projection_benchmark
          where ${sql.identifier(column)}->>'name' ilike '%benchmark%'`);
        timings[column].push(performance.now() - start);
        expect(row?.n).toBe(200);
      }
    }
    console.log('search projection benchmark (200 × 256KiB, ms):', JSON.stringify(timings));
  });
});


test('unprojected old rows remain searchable until backfilled', async () => {
  const id = ids.get('plain')!;
  await db.update(projectSessions).set({ metadata: { name: 'legacy-fallback' } }).where(eq(projectSessions.sessionId, id));
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.execute(sql`update kortix.project_sessions set search_metadata = null where session_id = ${id}`);
  });
  expect(await search('legacy-fallback')).toEqual(['plain']);
  await db.execute(sql`update kortix.project_sessions set search_metadata = '{}'::jsonb where session_id = ${id}`);
  expect(await search('legacy-fallback')).toEqual(['plain']);
  const [row] = await db.execute(sql`select search_metadata from kortix.project_sessions where session_id = ${id}`);
  expect(row?.search_metadata).toEqual({ name: 'legacy-fallback' });
});
