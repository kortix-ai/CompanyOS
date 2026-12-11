/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): an agent session's config routes in
 * view mode (Drive-style Access Plan A4.5, owner decision M1, round 3).
 *
 * M1 makes git admin-only: in view mode a session never gets the repository
 * (its row holds `repository_access: false` and the view marker, as session
 * create stores it). It keeps the config API: a config read or write at the
 * config volume head is decided by its level on each path (AD2, A7.x, Q5):
 * write saves, read suggests (202 held), none answers 404. Everything that
 * reads git, and every file that is no config (workspace content), keeps
 * 403 `session_repository_access_denied` with reason `git_needs_manage`.
 * With the flag off a session without repository access is refused, as
 * today.
 *
 * The sessions' agent `worker` holds, by config grants: write on
 * `/Agents/b.yaml`, read on `/Skills`, nothing on `/Config`. Every fixture
 * is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants, storeGrant } = await import('./helpers/path-access-fixtures');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { app } = await import('../index');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-session-config-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-view-session-config-routes');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  fx.remove();
});

/** The session metadata session create stores in view mode (M1). */
const VIEW_SESSION = { repository_access: false, repository_access_view: true };
/** The agent's list: every config action, and the git read (view mode refuses git whatever the list holds). */
const LIST = ['project.file.read', 'project.file.write', 'project.agent.write', 'project.config.automerge', 'project.gitops.read'];
/** {@link LIST} without the git read: with the flag off such a session has no repository access. */
const NO_GIT = LIST.filter((action) => action !== 'project.gitops.read');

const agentFile = (name: string) => `agents:\n  ${name}:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;
const CONFIG: Record<string, string> = {
  'kortix.yaml': 'default_agent: worker\nimports:\n  - agents/\nproject:\n  name: Synthetic\n',
  'agents/worker.yaml': agentFile('worker'),
  'agents/b.yaml': agentFile('b'),
  'skills/triage/SKILL.md': '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n',
  'workflows/daily.md': '# Daily\n',
};
/** Workspace content on the volume: no config path. */
const CONTENT = { 'memory/notes.md': '# Synthetic notes\n' };

/** A workspace served from its config volume, automerge on; `view`: `path_access` on and seeded (view mode). */
async function workspace(view: boolean): Promise<Workspace> {
  const w = await fx.workspace('on', { main: CONFIG, volume: { ...CONFIG, ...CONTENT } });
  const experimental = { config_volume: true, change_request_automerge: true, ...(view ? { path_access: true } : {}) };
  const seed = view ? { path_access_seed: { version: 'synthetic', at: new Date().toISOString() } } : {};
  await db.update(projects).set({ metadata: { experimental, ...seed } }).where(eq(projects.projectId, w.projectId));
  const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
  await storeGrant(w, 'config', '/Agents/b.yaml', worker, 'write');
  await storeGrant(w, 'config', '/Skills', worker, 'read');
  return w;
}

const push = (w: Workspace, token: string, path: string, content: string) =>
  call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: a change', files: [{ path, content }], removes: [] });

async function get(w: Workspace, token: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(`/v1/projects/${w.projectId}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = (res.headers.get('content-type') ?? '').includes('json') ? ((await res.json()) as Record<string, unknown>) : {};
  return { status: res.status, body };
}

/** The answer of a refused repository request: status, code, reason. */
const refusal = async (w: Workspace, token: string, path: string) => {
  const { status, body } = await get(w, token, path);
  return [status, body.code, body.reason];
};
const GIT_NEEDS_MANAGE = [403, 'session_repository_access_denied', 'git_needs_manage'];

describe('view mode: a session keeps the config API at its level; git and workspace content stay refused (M1)', () => {
  test('config push: write on /Agents/b.yaml saves (200), read on /Skills suggests (202 held), none on /Config saves nothing', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const write = await push(w, s.bearer.token, 'agents/b.yaml', agentFile('b').replace('Synthetic.', 'Edited.'));
    expect([write.status, write.body.status]).toEqual([200, 'applied']);
    const read = await push(w, s.bearer.token, 'skills/triage/SKILL.md', '---\nname: triage\ndescription: edited\n---\n');
    expect([read.status, read.body.status]).toEqual([202, 'held']);
    // None: nothing is saved, and the answer holds no content of the file. The write path holds an agent's change at
    // any level below write for a person (`config_level_insufficient`), as it does for every seeded agent session.
    const none = await push(w, s.bearer.token, 'workflows/daily.md', '# Edited\n');
    expect([none.status, none.body.status, (none.body.reason as { code?: string } | undefined)?.code]).toEqual([202, 'held', 'config_level_insufficient']);
    expect(JSON.stringify(none.body)).not.toContain('# Daily');
    expect(fx.fileAtHead(w, 'workflows/daily.md')).toBe('# Daily\n');
  });

  test('a config file at the volume head reads at its level: /Agents/b.yaml and /Skills 200, /Config 404', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const status = async (path: string) => (await get(w, s.bearer.token, `files/content?path=${encodeURIComponent(path)}`)).status;
    expect({ b: await status('agents/b.yaml'), skill: await status('skills/triage/SKILL.md'), daily: await status('workflows/daily.md') }).toEqual({ b: 200, skill: 200, daily: 404 });
    // The rest of the files at none: the worker's own file, the root manifest (in /Config).
    expect({ worker: await status('agents/worker.yaml'), root: await status('kortix.yaml') }).toEqual({ worker: 404, root: 404 });
    // files/raw reads as files/content.
    expect({ b: (await get(w, s.bearer.token, 'files/raw?path=agents%2Fb.yaml')).status, daily: (await get(w, s.bearer.token, 'files/raw?path=workflows%2Fdaily.md')).status }).toEqual({ b: 200, daily: 404 });
  });

  test('a config folder at the volume head lists and archives at its level: a path at none is left out, an archive that holds one is refused', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const listed = async (folder: string) => ((await get(w, s.bearer.token, `files?path=${folder}`)).body as unknown as Array<{ path: string }>).map((e) => e.path);
    expect({ skills: await listed('skills'), agents: await listed('agents'), workflows: await listed('workflows') }).toEqual({
      skills: ['skills/triage/SKILL.md'],
      agents: ['agents/b.yaml'],
      workflows: [],
    });
    const archive = async (folder: string) => (await get(w, s.bearer.token, `files/archive?path=${folder}`)).status;
    expect({ skills: await archive('skills'), agents: await archive('agents'), workflows: await archive('workflows') }).toEqual({ skills: 200, agents: 403, workflows: 403 });
  });

  test('config versions (kortix config pull) read at the level: files and changed paths at none are left out', async () => {
    const w = await workspace(true);
    // The owner changes a file at none for the session, then one it reads.
    expect((await push(w, w.token, 'workflows/daily.md', '# Owner edit\n')).status).toBe(200);
    expect((await push(w, w.token, 'skills/triage/SKILL.md', '---\nname: triage\ndescription: owner edit\n---\n')).status).toBe(200);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const list = await get(w, s.bearer.token, 'config/versions?limit=5');
    expect(list.status).toBe(200);
    const versions = (list.body as { versions: Array<{ id: string; paths: string[] }> }).versions;
    expect(versions.map((v) => v.paths)).toEqual([['skills/triage/SKILL.md'], [], []]);
    const detail = await get(w, s.bearer.token, `config/versions/${versions[1]!.id}`);
    const body = detail.body as { files: Array<{ path: string }>; diff: Array<{ path: string }> };
    expect([detail.status, body.files.map((f) => f.path), body.diff.map((d) => d.path)]).toEqual([200, ['agents/b.yaml', 'skills/triage/SKILL.md'], []]);
  });

  test('git, workspace content, the whole tree and older versions: 403 session_repository_access_denied, reason git_needs_manage', async () => {
    const w = await workspace(true);
    const initial = fx.headOf(w);
    expect((await push(w, w.token, 'agents/b.yaml', agentFile('b').replace('Synthetic.', 'Owner edit.'))).status).toBe(200);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const reads = [
      'files/content?path=memory%2Fnotes.md',
      'files?path=memory',
      'files?path=',
      'files/archive?path=',
      'files/search?q=daily',
      'files/history?path=agents%2Fb.yaml',
      `files/content?path=agents%2Fb.yaml&ref=${initial}`,
      'branches',
      'commits',
    ];
    const answers: Record<string, unknown> = {};
    for (const path of reads) answers[path] = await refusal(w, s.bearer.token, path);
    expect(answers).toEqual(Object.fromEntries(reads.map((path) => [path, GIT_NEEDS_MANAGE])));
  });

  test('flag off: a session without repository access is refused the config API, as today', async () => {
    const w = await workspace(false);
    // Its agent's list has no `project.gitops.read`: no repository access.
    const s = await fx.agentSession(w, w.owner, NO_GIT, 'worker', { repository_access: false });
    const answer = await push(w, s.bearer.token, 'agents/b.yaml', agentFile('b'));
    expect([answer.status, answer.body.code]).toEqual([403, 'session_repository_access_denied']);
    expect(answer.body.reason).toBeUndefined();
  });
});
