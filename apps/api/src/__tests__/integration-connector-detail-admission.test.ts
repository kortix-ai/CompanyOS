/**
 * Connector detail admission (real Postgres, the assembled app): one detail
 * read at a time on a replica, taken after authentication and before the
 * workspace gate, whatever the URL name, the method or the caller.
 *
 * `connectors` is locked from a second PostgreSQL session, so an admitted
 * detail read stays inside its installed-profile statement until the lock ends.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { accountMembers, connectors } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { setComposioRestClientForTest } from '../connectors/composio-catalog-search';
import { actorForUser, workspaceRoleFor } from '../iam';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';
import { PgClient } from './helpers/pg-client';
// eslint-disable-next-line kortix-api/layers -- Integration test drives the assembled application over HTTP.
const { app } = await import('../app');

const LINEAR = 'kortix:linear';
const LINEAR_URL = 'https://mcp.linear.app/mcp';
// The catalogue's two upstreams answer at once: an index of one unrelated app, no surface page, no managed toolkits.
const network = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
  async (input: Parameters<typeof fetch>[0]) => String(input) === 'https://integrations.sh/api.json'
    ? Response.json({ data: [{ id: 'synthetic', kind: 'mcp', slug: 'synthetic', name: 'Synthetic', domain: 'synthetic.example.test' }] })
    : new Response(null, { status: 404 }),
  { preconnect: () => {} },
));
setComposioRestClientForTest({ toolkits: { list: async () => ({ items: [] }) } });

interface Person { project: SeededProject; token: string; profile: string }
const seeded: SeededProject[] = [];
const people: string[] = [];
const locker = new PgClient({ connectionString: localTestDatabaseUrl() });
let ada: Person;
let bo: Person;

/** An owner of a new workspace whose Linear profile has its own slug. */
async function owner(profile: string): Promise<Person> {
  const project = await seedProject(`detail-admission-${profile}`);
  seeded.push(project);
  const userId = crypto.randomUUID();
  people.push(userId);
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
  await db.insert(connectors).values({
    accountId: project.account_id, projectId: project.project_id, slug: profile, name: profile,
    providerType: 'mcp', config: { url: LINEAR_URL },
  });
  const { secretKey } = await createAccountToken({ accountId: project.account_id, userId, name: profile });
  return { project, token: secretKey, profile };
}

type Alias = 'projects' | 'workspaces';
const get = (path: string, token?: string, method = 'GET') =>
  Promise.resolve(app.request(path, { method, headers: token ? { authorization: `Bearer ${token}` } : {} }));
const detail = (caller: { token?: string }, alias: Alias, method = 'GET', project = ada.project, id = LINEAR) =>
  get(`/v1/connectors/${alias}/${project.project_id}/discover/connectors/detail?id=${id}`, caller.token, method);

/** Statements of the app waiting for the lock on a table. */
const blocked = async (table: string) =>
  (await locker.query<{ pid: number }>('select pid from pg_locks where not granted and relation = $1::regclass', [`kortix.${table}`])).rows;
async function waitUntil(done: () => boolean | Promise<boolean>, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (await done()) return true;
  return false;
}
const lock = async (...tables: string[]) => {
  await locker.query('begin');
  await locker.query(`lock table ${tables.map((table) => `kortix.${table}`).join(', ')} in access exclusive mode`);
};
const unlock = () => locker.query('rollback');

async function expectBusy(response: Response, method = 'GET') {
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('5');
  if (method === 'GET') expect(await response.json()).toMatchObject({ code: 'cost_read_busy', retry_after_seconds: 5 });
}

beforeAll(async () => {
  await locker.connect();
  ada = await owner('ada-linear');
  bo = await owner('bo-linear');
  expect((await detail(ada, 'workspaces')).status).toBe(200);
});
afterEach(unlock);
afterAll(async () => {
  await locker.end();
  for (const { project_id } of seeded) await db.delete(connectors).where(eq(connectors.projectId, project_id));
  await removeSeeded(seeded);
  for (const id of people) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  network.mockRestore();
  setComposioRestClientForTest(null);
});

test('a burst over both names, methods and callers holds one connection; the rest answer 429 at once and other routes stay responsive', async () => {
  await lock('connectors');
  const calls = Array.from({ length: 13 }, (_, i) => {
    const caller = i % 2 ? bo : ada;
    const method = i % 4 < 2 ? 'GET' : 'HEAD';
    return { method, response: detail(caller, i % 3 ? 'workspaces' : 'projects', method, caller.project) };
  });
  const answered: Array<{ method: string; response: Response }> = [];
  for (const { method, response } of calls) void response.then((r) => answered.push({ method, response: r }));

  await waitUntil(async () => answered.length === 12 || (await blocked('connectors')).length === 6);
  expect({ reads: (await blocked('connectors')).length, refused: answered.length }).toEqual({ reads: 1, refused: 12 });
  for (const { method, response } of answered) await expectBusy(response, method);

  // Another route that authenticates and reads the database, while the admitted read still waits.
  const me = await Promise.race([get('/v1/me', bo.token), Bun.sleep(2_000)]);
  expect(me?.status).toBe(200);
  expect(answered).toHaveLength(12);

  await unlock();
  expect((await Promise.all(calls.map(({ response }) => response))).filter((r) => r.status === 200)).toHaveLength(1);
}, 30_000);

test('authentication and authorization answer as before, and an admitted read holds only its own workspace', async () => {
  for (const alias of ['projects', 'workspaces'] as const) {
    for (const person of [ada, bo]) {
      const response = await detail(person, alias, 'GET', person.project);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ item: { id: LINEAR }, installed: [person.profile] });
      expect((await detail(person, alias, 'HEAD', person.project)).status).toBe(200);
    }
    expect((await detail(bo, alias)).status).toBe(403);
    expect((await detail(bo, alias, 'HEAD')).status).toBe(403);
    expect((await detail(ada, alias, 'GET', ada.project, 'kortix:missing')).status).toBe(404);
  }
  expect((await get(`/v1/connectors/workspaces/${crypto.randomUUID()}/discover/connectors/detail?id=${LINEAR}`, ada.token)).status).toBe(404);

  // A credential that fails authentication hears 401, never the 429 of a read it may not make.
  const scoped = await createAccountToken({
    accountId: bo.project.account_id, projectId: bo.project.project_id, userId: people[1]!, name: 'bound-to-bo',
  });
  await lock('connectors');
  const held = detail(ada, 'projects');
  expect(await waitUntil(async () => (await blocked('connectors')).length === 1)).toBe(true);
  for (const alias of ['projects', 'workspaces'] as const) {
    expect((await detail({}, alias)).status).toBe(401);
    expect((await detail({ token: 'kortix_pat_not-a-real-token' }, alias)).status).toBe(401);
    // A token bound to another workspace is refused by authentication itself.
    expect((await detail({ token: scoped.secretKey }, alias)).status).toBe(403);
    await expectBusy(await detail(bo, alias, 'GET', bo.project));
  }
  await unlock();
  expect((await held).status).toBe(200);
}, 30_000);

test('a detail that fails early keeps the permit until its profile read settles', async () => {
  await lock('connectors');
  let settled = false;
  const unknown = detail(ada, 'projects', 'GET', ada.project, 'kortix:missing').finally(() => { settled = true; });
  expect(await waitUntil(async () => (await blocked('connectors')).length === 1)).toBe(true);
  await Bun.sleep(50);
  expect(settled).toBe(false);
  await expectBusy(await detail(bo, 'workspaces', 'GET', bo.project));
  await unlock();
  expect((await unknown).status).toBe(404);
  expect((await detail(bo, 'workspaces', 'GET', bo.project)).status).toBe(200);
}, 30_000);

/** Start `run` on unread authorization facts, fail its principal read, and say whether it settled before the read beside it. */
async function failPrincipalRead<T>(run: () => Promise<T>) {
  await lock('role_assignments', 'account_deletion_requests');
  let settled = false;
  const failing = run().finally(() => { settled = true; });
  failing.catch(() => {});
  expect(await waitUntil(async () =>
    (await blocked('role_assignments')).length === 1 && (await blocked('account_deletion_requests')).length === 1)).toBe(true);
  for (const { pid } of await blocked('role_assignments')) await locker.query('select pg_cancel_backend($1)', [pid]);
  expect(await waitUntil(async () => (await blocked('role_assignments')).length === 0)).toBe(true);
  await Bun.sleep(50);
  return { failing, settledEarly: settled };
}

test('an authorization read that fails keeps the permit until the read beside it settles', async () => {
  const cy = await owner('cy-linear'); // nothing about this workspace is memoized yet
  const { failing, settledEarly } = await failPrincipalRead(() => detail(cy, 'projects', 'GET', cy.project));
  expect(settledEarly).toBe(false);
  await expectBusy(await detail(bo, 'workspaces', 'GET', bo.project));
  await unlock();
  expect((await failing).status).toBeGreaterThanOrEqual(500);
  expect((await detail(cy, 'projects', 'GET', cy.project)).status).toBe(200);
}, 30_000);

test('the role read of the workspace gate waits for the read beside it too', async () => {
  const { account_id, project_id } = (await owner('di-linear')).project;
  const { failing, settledEarly } = await failPrincipalRead(() =>
    workspaceRoleFor(actorForUser(people.at(-1)!, account_id), project_id));
  expect(settledEarly).toBe(false);
  await unlock();
  await expect(failing).rejects.toThrow();
}, 30_000);
