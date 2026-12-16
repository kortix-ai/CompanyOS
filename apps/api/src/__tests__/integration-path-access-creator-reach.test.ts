/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories, archives in memory): what a person who
 * creates through a create permission, but may not write, gives (Drive-style
 * Access Plan AD89; Strix findings 6 and 7 of PR #14665).
 *
 * One workspace with `path_access` on: the root imports `agents/` and
 * `connectors/`. Principals: CREATOR, a member (it holds
 * `project.agent.create` and `project.connector.create`) who also reads files
 * and pushes; READER, the same and `project.secret.read`. Neither holds
 * `project.agent.write` or `project.connector.write`. A workspace secret
 * `EXAMPLE_TOKEN` exists, open to everyone in the workspace.
 *
 * - Finding 6: a new agent may declare lines only within the creator's own
 *   reach. `secrets: all`, `connectors: all`, `apps: all` and a permission
 *   the creator lacks are held as a suggestion. On the second save of the
 *   creator's own file, the manage the creation gave them changes no line
 *   beyond that reach either; a description edit still saves.
 * - Finding 7: a new connector binds (`auth.secret`) only a secret the
 *   creator may read. CREATOR's binding is held, also when it is added on a
 *   later save of their own connector file; READER's saves.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { eq } = await import('drizzle-orm');
const { changeRequests, connectors, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');
const archiveStore = await import('../config-releases/store');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { agentFile, personWithId } = await import('./helpers/path-access-fixtures');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('path-access-creator-reach');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-creator-reach-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
const store = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());

const READS = ['project.read', 'project.file.read', 'project.gitops.push'];

/** One connector in its own file: an MCP server, with a secret bound or none. */
const connectorFile = (slug: string, secret: string | null) =>
  [
    'connectors:',
    `  - slug: ${slug}`,
    '    provider: mcp',
    '    url: https://tools.example.test/mcp',
    '    auth:',
    `      type: ${secret ? 'bearer' : 'none'}`,
    ...(secret ? [`      secret: ${secret}`] : []),
    '',
  ].join('\n');

const CONFIG: Record<string, string> = {
  'kortix.yaml': ['default_agent: worker', 'imports:', '  - agents/', '  - connectors/', ''].join('\n'),
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.'),
  'connectors/base.yaml': connectorFile('example-base', null),
};

let w: Workspace;
let creator = '';
let reader = '';
/** A second creator with no open suggestion: the connector route reads kortix.yaml through a suggestion and joins it. */
let routeCreator = '';

async function save(bearer: string, path: string, content: string) {
  const body = { base: fx.headOf(w), message: `synthetic: ${path}`, files: [{ path, content }], removes: [] };
  const r = await call({ ...w, token: bearer }, 'POST', `/v1/projects/${w.projectId}/config/changes`, body);
  return {
    status: r.status,
    outcome: r.body.status ?? null,
    code: r.body.code ?? null,
    reason: (r.body.reason as { text?: string } | undefined)?.text ?? null,
    crId: (r.body.change_request as { cr_id?: string } | undefined)?.cr_id ?? null,
  };
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-creator-reach');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: true } } })
    .where(eq(projects.projectId, w.projectId));
  creator = (await personWithId(w, { actions: READS }, 'creator')).bearer;
  reader = (await personWithId(w, { actions: [...READS, 'project.secret.read'] }, 'reader')).bearer;
  routeCreator = (await personWithId(w, { actions: READS }, 'route-creator')).bearer;
  const secret = await call(w, 'POST', `/v1/projects/${w.projectId}/secrets`, { name: 'EXAMPLE_TOKEN', value: 'synthetic-value', strategy: 'broker', consumer: 'connector' });
  expect(secret.status).toBe(200);
}, 120_000);

afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  store.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const HELD = { status: 202, outcome: 'held' };
const APPLIED = { status: 200, outcome: 'applied' };
/** An agent file of `name` with `lines` in place of the empty grant lines. */
const agentWith = (name: string, lines: Record<string, string>, description = 'Made by a member.') => {
  let text = agentFile(name, description);
  for (const [key, value] of Object.entries(lines)) text = text.replace(new RegExp(`${key}: \\[\\]`), `${key}: ${value}`);
  return text;
};

describe('a new agent declares lines within its creator\'s reach (finding 6)', () => {
  test('an agent with no lines saves', async () => {
    expect(await save(creator, 'agents/helper.yaml', agentFile('helper', 'Made by a member.'))).toMatchObject(APPLIED);
  });

  test('secrets all, connectors all, apps all, or a permission the creator lacks → held each', async () => {
    expect(await save(creator, 'agents/greedy-secrets.yaml', agentWith('greedy-secrets', { secrets: 'all' }))).toMatchObject(HELD);
    expect(await save(creator, 'agents/greedy-connectors.yaml', agentWith('greedy-connectors', { connectors: 'all' }))).toMatchObject(HELD);
    expect(await save(creator, 'agents/greedy-apps.yaml', agentFile('greedy-apps', 'Made by a member.').replace('    secrets: []\n', '    secrets: []\n    apps: all\n'))).toMatchObject(HELD);
    expect(await save(creator, 'agents/greedy-perms.yaml', agentWith('greedy-perms', { kortix_permissions: '[project.agent.write]' }))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'agents/greedy-secrets.yaml')).toBeFalsy();
  });

  test('a connector the workspace has is within reach: the agent saves', async () => {
    expect(await save(creator, 'agents/with-base.yaml', agentWith('with-base', { connectors: '[example-base]' }))).toMatchObject(APPLIED);
  });

  test("the creator's own file: a description edit saves; secrets all is held", async () => {
    expect(await save(creator, 'agents/helper.yaml', agentFile('helper', 'Edited.'))).toMatchObject(APPLIED);
    expect(await save(creator, 'agents/helper.yaml', agentWith('helper', { secrets: 'all' }, 'Edited.'))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'agents/helper.yaml')).toContain('secrets: []');
  });
});

describe('the author of a suggestion beyond their reach does not accept it with their creator manage', () => {
  test('a creator holds secrets all on their own agent, then merges their own suggestion: refused; the file keeps no secret', async () => {
    const solo = (await personWithId(w, { actions: READS }, 'solo')).bearer;
    expect(await save(solo, 'agents/solo.yaml', agentFile('solo', 'Made by a member.'))).toMatchObject(APPLIED);
    const held = await save(solo, 'agents/solo.yaml', agentWith('solo', { secrets: 'all' }));
    expect(held).toMatchObject(HELD);
    const [cr] = await db.select({ metadata: changeRequests.metadata }).from(changeRequests).where(eq(changeRequests.crId, held.crId!));
    const revision = (cr!.metadata as { held_change?: { revision?: number } }).held_change?.revision ?? 1;
    const merged = await call({ ...w, token: solo }, 'POST', `/v1/projects/${w.projectId}/change-requests/${held.crId}/merge`, { expected_revision: revision });
    expect(merged.status).not.toBe(200);
    expect(fx.fileAtHead(w, 'agents/solo.yaml')).toContain('secrets: []');
  });
});

describe('a new connector binds only a secret its creator may read (finding 7)', () => {
  test('CREATOR (no project.secret.read): a new connector that binds EXAMPLE_TOKEN → held; a new one with no secret → saved', async () => {
    const bound = await save(creator, 'connectors/bound.yaml', connectorFile('example-bound', 'EXAMPLE_TOKEN'));
    expect(bound).toMatchObject(HELD);
    expect(bound.reason).toContain('Connector "example-bound" uses the secret EXAMPLE_TOKEN, which its author may not read.');
    expect(fx.fileAtHead(w, 'connectors/bound.yaml')).toBeFalsy();
    expect(await save(creator, 'connectors/made.yaml', connectorFile('example-made', null))).toMatchObject(APPLIED);
  });

  test("CREATOR binds EXAMPLE_TOKEN on a later save of their own connector file → held; the file keeps no secret", async () => {
    expect(await save(creator, 'connectors/made.yaml', connectorFile('example-made', 'EXAMPLE_TOKEN'))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'connectors/made.yaml')).not.toContain('EXAMPLE_TOKEN');
  });

  test('a creator through POST /connectors (create-only): the route binds no secret; a binding asks the binding route (project.connector.write)', async () => {
    const add = (slug: string, auth: Record<string, string>) =>
      call({ ...w, token: routeCreator }, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug, name: slug, provider: 'mcp', url: 'https://tools.example.test/mcp', auth });
    expect((await add('example-route-plain', { type: 'none' })).status).toBe(200);
    expect((await add('example-route-bound', { type: 'bearer', secret: 'EXAMPLE_TOKEN' })).status).toBe(200);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    expect(root).toContain('example-route-bound');
    expect(root).not.toContain('EXAMPLE_TOKEN');
  });

  test('Strix review 4: CREATOR adds a channel connector through a config save → held, as the connector route refuses it; an MCP one saves', async () => {
    const channel = ['connectors:', '  - slug: example_channel', '    provider: channel', '    platform: slack', ''].join('\n');
    const held = await save(creator, 'connectors/channel.yaml', channel);
    expect(held).toMatchObject(HELD);
    expect(held.reason).toContain('Connector "example_channel" uses the provider channel, which only a connector administrator adds.');
    expect(fx.fileAtHead(w, 'connectors/channel.yaml')).toBeNull();
    expect(await save(creator, 'connectors/plain.yaml', connectorFile('example-plain', null))).toMatchObject(APPLIED);
  });

  test('Strix review 5: a creator through POST /connectors takes no reserved slug padded with spaces (400) and no built-in connector slug (409)', async () => {
    const { kortixAgentMcpUrl } = await import('../connectors/kortix-agent/host');
    const add = (slug: string, url = 'https://tools.example.test/mcp') =>
      call({ ...w, token: routeCreator }, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug, name: 'Synthetic', provider: 'mcp', url, auth: { type: 'none' } });
    expect((await add(' slack ')).status).toBe(400);
    expect((await add('kortix_toolbox', kortixAgentMcpUrl('toolbox'))).status).toBe(409);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    expect(root).not.toMatch(/slug: *'? *slack *'?\s*$/m);
    expect(root).not.toContain('kortix_toolbox');
  });

  test('Strix review 5: CREATOR declares a built-in connector slug, or the slug of a connector row with no kortix.yaml entry, through a config save → held each', async () => {
    const { kortixAgentMcpUrl } = await import('../connectors/kortix-agent/host');
    const toolbox = ['connectors:', '  - slug: kortix_toolbox', '    provider: mcp', `    url: ${kortixAgentMcpUrl('toolbox')}`, '    auth:', '      type: none', ''].join('\n');
    const held = await save(creator, 'connectors/toolbox.yaml', toolbox);
    expect(held).toMatchObject(HELD);
    expect(held.reason).toContain('Connector "kortix_toolbox" takes the name of a built-in, reserved or existing connector');
    await db.insert(connectors).values({ projectId: w.projectId, accountId: w.accountId, slug: 'example-desk', name: 'Desk', providerType: 'computer', config: {} });
    expect(await save(creator, 'connectors/desk.yaml', connectorFile('example-desk', null))).toMatchObject(HELD);
    expect(fx.fileAtHead(w, 'connectors/toolbox.yaml')).toBeNull();
    expect(fx.fileAtHead(w, 'connectors/desk.yaml')).toBeNull();
  });

  test('READER (project.secret.read, the value open to them): the same binding saves', async () => {
    expect(await save(reader, 'connectors/read.yaml', connectorFile('example-read', 'EXAMPLE_TOKEN'))).toMatchObject(APPLIED);
  });
});
