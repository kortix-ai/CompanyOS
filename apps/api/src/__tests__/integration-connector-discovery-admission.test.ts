import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { deadlineGuard, markDeadlineServed } from '../middleware/request-deadline';
import postgres from 'postgres';
import { accountMembers, connectors } from '@kortix/db';
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { kortixMcpCatalog } from '../connectors/mcp-apps';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';
import { clearAuthorizeCaches } from '../iam/authorize';
import * as workspaceFacts from '../iam/workspace-facts';
// eslint-disable-next-line kortix-api/layers -- Exercise the assembled HTTP middleware and real authorization SQL.
import { app } from '../app';

const syntheticDetail = async (id: string) => ({
  item: { id, kind: 'mcp' as const, slug: 'synthetic', name: 'Synthetic', domain: 'synthetic.example.test',
    description: null, url: null, icon: null, categories: [], feeds: [], popularity: null },
  variants: [{ id: 'synthetic-way', kind: 'mcp' as const, name: 'Synthetic', url: 'https://synthetic.example.test/mcp',
    docs: null, description: null, transports: [], requiresAuth: false, command: null,
    connector: { provider: 'mcp' as const, url: 'https://synthetic.example.test/mcp' } }],
});
// Only the external catalogue is synthetic. Authentication, authorization,
// workspace resolution and installed-profile SQL use the isolated database.
const catalog = spyOn(kortixMcpCatalog, 'detail').mockImplementation(syntheticDetail);
const workspaces: SeededProject[] = [];
const users: string[] = [];
const tokens: string[] = [];
let control: ReturnType<typeof postgres>;
let scopedToken = '';
let readToken = '';
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });

beforeAll(async () => {
  control = postgres(localTestDatabaseUrl(), { max: 1 });
  for (let i = 0; i < 2; i++) {
    const workspace = await seedProject(`synthetic-discovery-${i}`);
    workspaces.push(workspace);
    const userId = crypto.randomUUID();
    users.push(userId);
    await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
    await insertIntoView(db, accountMembers, { accountId: workspace.account_id, userId, accountRole: 'owner' });
    tokens.push((await createAccountToken({ accountId: workspace.account_id, userId, name: 'synthetic-discovery' })).secretKey);
    await db.insert(connectors).values({ accountId: workspace.account_id, projectId: workspace.project_id,
      slug: `synthetic-installed-${i}`, name: 'Synthetic', providerType: 'mcp', config: { url: 'https://synthetic.example.test/mcp' } });
    if (i === 0) {
      scopedToken = (await createAccountToken({ accountId: workspace.account_id, userId, projectId: workspace.project_id,
        name: 'synthetic-bound' })).secretKey;
      readToken = (await createAccountToken({ accountId: workspace.account_id, userId, projectId: workspace.project_id,
        scopes: { preset: 'read' }, name: 'synthetic-read' })).secretKey;
    }
  }
});
afterAll(async () => {
  server.stop(true);
  catalog.mockRestore();
  await removeSeeded(workspaces);
  for (const id of users) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  await control.end();
});
const detail = (index = 0, alias = 'workspaces') =>
  `/v1/connectors/${alias}/${workspaces[index]?.project_id}/discover/connectors/detail?id=synthetic`;
const request = async (path: string, token = tokens[0], method = 'GET') => fetch(new URL(path, server.url), {
  method, headers: token ? { authorization: `Bearer ${token}` } : {},
});
const blockedProfiles = async () => {
  await control`select pg_stat_clear_snapshot()`;
  const [row] = await control`select count(*)::int as n from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'
      and query like 'select %"kortix"."connectors"%'`;
  return Number(row?.n);
};
async function until(check: () => Promise<boolean>) {
  const deadline = performance.now() + 5000;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error('Synthetic database barrier was not reached');
    await Bun.sleep(5);
  }
}

test('one detail burst cannot fill the request pool; both aliases and HEAD share admission', async () => {
  await control`begin`;
  await control`lock table kortix.connectors in access exclusive mode`;
  const requests: Promise<Response>[] = [];
  try {
    requests.push(request(detail()));
    await until(async () => (await blockedProfiles()) === 1);
    const excess = Array.from({ length: 12 }, (_, i) => request(detail(i % 2, i % 2 ? 'projects' : 'workspaces'), tokens[i % 2], i % 3 ? 'GET' : 'HEAD'));
    requests.push(...excess);
    let completed = false;
    const responses = Promise.all(excess).then(value => { completed = true; return value; });
    await until(async () => completed || (await blockedProfiles()) >= 6);
    expect(await blockedProfiles()).toBe(1);
    for (const response of await responses) {
      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('5');
    }
    expect(await (await request(detail())).json()).toMatchObject({ error: 'rate_limit_exceeded', code: 'cost_read_busy', retry_after_seconds: 5 });
    expect((await request(detail(), '')).status).toBe(401);
    expect((await request(detail(), 'invalid')).status).toBe(401);
    expect((await request(detail(1), scopedToken)).status).toBe(403);
    expect((await request(detail(1), readToken)).status).toBe(403);
    // Real unrelated DB-backed route, while the profile query still owns its slot.
    expect((await request('/v1/accounts', tokens[1])).status).toBe(200);
  } finally {
    await control`rollback`;
    await Promise.allSettled(requests);
  }
  expect((await requests[0])?.status).toBe(200);
  const own = await request(detail(1), tokens[1]);
  expect(own.status).toBe(200);
  expect(await own.json()).toMatchObject({ installed: ['synthetic-installed-1'] });
  expect(await (await request(detail())).json()).toMatchObject({ installed: ['synthetic-installed-0'] });
  expect((await request(detail(1), tokens[0])).status).toBe(403);
  expect((await request(detail(), readToken)).status).toBe(403);
  expect((await request(detail(), scopedToken)).status).toBe(200);
  expect((await request(detail().replace(workspaces[0]?.project_id ?? '', crypto.randomUUID()))).status).toBe(404);
});

test('catalogue rejection drains a started profile read before releasing admission', async () => {
  await control`begin`;
  await control`lock table kortix.connectors in access exclusive mode`;
  let rejectCatalog: (error: Error) => void = () => { throw new Error('not initialized'); };
  const failed = new Promise<never>((_, reject) => { rejectCatalog = reject; });
  catalog.mockImplementationOnce(() => failed);
  let answered = false;
  const first = request(detail()).then(response => { answered = true; return response; });
  try {
    await until(async () => (await blockedProfiles()) === 1);
    rejectCatalog(new Error('Connector not found'));
    const busy = await request(detail(1), tokens[1]);
    expect(busy.status).toBe(429);
    expect(answered).toBe(false);
    expect(await blockedProfiles()).toBe(1);
  } finally {
    await control`rollback`;
    await first;
  }
  expect((await first).status).toBe(404);
  expect((await request(detail(1), tokens[1])).status).toBe(200);
});

test('authorization rejection drains its started principal query before releasing admission', async () => {
  clearAuthorizeCaches();
  await control`begin`;
  await control`lock table kortix.role_assignments in access exclusive mode`;
  let factsCalled = false;
  const facts = spyOn(workspaceFacts, 'workspaceFactsOf').mockImplementationOnce(async () => {
    factsCalled = true;
    throw new Error('synthetic authorization read failure');
  });
  const principalReads = async () => {
    await control`select pg_stat_clear_snapshot()`;
    const [row] = await control`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query like 'select coalesce%' and pid <> pg_backend_pid()`;
    return Number(row?.n);
  };
  let answered = false;
  const first = request(detail(0, 'projects')).then(response => { answered = true; return response; });
  try {
    await until(async () => factsCalled && (await principalReads()) >= 1);
    expect((await request(detail(1), tokens[1])).status).toBe(429);
    expect(answered).toBe(false);
    expect(await principalReads()).toBeGreaterThanOrEqual(1);
  } finally {
    await control`rollback`;
    await first;
    facts.mockRestore();
  }
  expect((await first).status).toBe(500);
  expect((await request(detail(1), tokens[1])).status).toBe(200);
});

test('an outer deadline does not release admission while the assembled request still runs', async () => {
  // Connector routes are currently exempt from the API deadline. Do not change
  // that contract: wrap the assembled app to model an ingress deadline instead.
  const ingress = new Hono();
  let fire: () => void = () => { throw new Error('timer not initialized'); };
  const handle = setTimeout(() => {}, 60_000);
  clearTimeout(handle);
  ingress.use('*', deadlineGuard(25_000, markDeadlineServed, {
    set: callback => { fire = callback; return handle; }, clear: () => {},
  }));
  ingress.all('*', c => app.fetch(c.req.raw));
  let entered: () => void = () => { throw new Error('not initialized'); };
  const inside = new Promise<void>(resolve => { entered = resolve; });
  let release: () => void = () => { throw new Error('not initialized'); };
  const held = new Promise<void>(resolve => { release = resolve; });
  catalog.mockImplementationOnce(async id => { entered(); await held; return syntheticDetail(id); });
  const first = ingress.request(detail(), { headers: { authorization: `Bearer ${tokens[0]}` } });
  try {
    await inside;
    fire();
    expect((await first).status).toBe(503);
    expect((await request(detail(1), tokens[1])).status).toBe(429);
  } finally {
    release();
    await first;
  }
  let response = await request(detail(1), tokens[1]);
  await until(async () => {
    if (response.status !== 429) return true;
    response = await request(detail(1), tokens[1]);
    return response.status !== 429;
  });
  expect(response.status).toBe(200);
});

test('admission precedes canonical workspace lookup and ignores attacker-selected workspace ids', async () => {
  await control`begin`;
  await control`lock table kortix.projects in access exclusive mode`;
  const workspaceReads = async () => {
    await control`select pg_stat_clear_snapshot()`;
    const [row] = await control`select count(distinct pid)::int as n from pg_locks
      where relation = 'kortix.projects'::regclass and not granted`;
    return Number(row?.n);
  };
  const first = request(detail());
  const excess: Promise<Response>[] = [];
  try {
    await until(async () => (await workspaceReads()) >= 1);
    // These ids have no relation to the authenticated principals. They must
    // neither select a different budget nor start another workspace read.
    for (const alias of ['projects', 'workspaces']) excess.push(request(
      `/v1/connectors/${alias}/${crypto.randomUUID()}/discover/connectors/detail?id=synthetic`, tokens[1],
    ));
    let completed = false;
    const answered = Promise.all(excess).then(value => { completed = true; return value; });
    await until(async () => completed || (await workspaceReads()) >= 3);
    expect(await workspaceReads()).toBe(1);
    for (const response of await answered) expect(response.status).toBe(429);
  } finally {
    await control`rollback`;
    await Promise.allSettled([first, ...excess]);
  }
  expect((await first).status).toBe(200);
});

test('the real CLI surfaces busy once without retrying or reading tools', async () => {
  let entered: () => void = () => { throw new Error('not initialized'); };
  const inside = new Promise<void>(resolve => { entered = resolve; });
  let release: () => void = () => { throw new Error('not initialized'); };
  const held = new Promise<void>(resolve => { release = resolve; });
  catalog.mockImplementationOnce(async id => { entered(); await held; return syntheticDetail(id); });
  const first = request(detail());
  await inside;
  const paths: string[] = [];
  const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => {
    paths.push(new URL(req.url).pathname);
    return app.fetch(req);
  } });
  try {
    const child = Bun.spawn([process.execPath, new URL('../../../cli/src/index.ts', import.meta.url).pathname,
      'connectors', 'catalog', 'show', 'synthetic', '--project', workspaces[1]?.project_id ?? '', '--json'], {
      cwd: '/tmp', env: { PATH: process.env.PATH ?? '', HOME: '/tmp', NO_COLOR: '1',
        KORTIX_API_URL: `${proxy.url.origin}/v1`, KORTIX_TOKEN: tokens[1],
        KORTIX_PROJECT_ID: workspaces[1]?.project_id, KORTIX_NO_UPDATE_CHECK: '1',
        KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_CONFIG_FILE: `/tmp/synthetic-cli-${crypto.randomUUID()}.json` },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [exit, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit).toBe(1);
    expect(out).toBe('');
    expect(error).toContain('Connector detail is busy on this server. Retry shortly.');
    expect(paths.filter(path => path.endsWith('/discover/connectors/detail'))).toHaveLength(1);
    expect(paths.some(path => path.endsWith('/discover/connectors/tools'))).toBe(false);
  } finally {
    proxy.stop(true);
    release();
    await first;
  }
});
