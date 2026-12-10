/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * one file per agent (Drive-style Access Plan A1.2, A1.3).
 *
 * - The operator's switch of `path_access` to on (`PUT /v1/admin/api/projects/:id/features`)
 *   first moves every agent, root or imported, into `agents/<name>.yaml` with
 *   its prompt inline, in ONE config volume version authored by Kortix. The
 *   compiled agent config at the new head is the one at the old head.
 * - Turning it off moves nothing back; on again saves no version.
 * - A volume with no head refuses (409 `agent_split_no_volume_head`), through
 *   both `features` routes, and the flag stays off.
 * - While on, an agent the API creates gets its own file with its prompt
 *   inline, and the root is not written. With the flag off the same request
 *   writes the root and `agents/<name>.md`, as before.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { browserSession } = await import('./helpers/browser-session');
const { insertIntoView } = await import('./helpers/compat-views');
const { and, eq } = await import('drizzle-orm');
const { accountMembers, configVersionPaths, platformUserRoles, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { agentConfigEtag, resolveCompiledAgentConfigForSession } = await import('../projects/lib/compile-agent-config');

const fake = fakePlatinum();
const { workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-path-access-split-' });
const OPERATOR = crypto.randomUUID();
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
let operator: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-agent-split');
  fake.install();
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operator = await browserSession(OPERATOR);
});
afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  await operator?.dispose();
  fake.uninstall();
  remove();
});

/** Two root agents with `.md` prompts and one imported agent; a comment and keys that are not agents. */
const SPLIT_FIXTURE: Record<string, string> = {
  'kortix.yaml': `# Synthetic split fixture.
default_agent: alpha
imports:
  - team/gamma.yaml
skills:
  triage: skills/triage # kept in the root
agents:
  alpha:
    description: Answers questions.
    primary: true
    prompt_file: agents/alpha.md
    skills: [triage]
  beta:
    description: Writes drafts.
    prompt_file: agents/beta.md
`,
  'team/gamma.yaml': `agents:
  gamma:
    description: Reviews drafts.
    prompt_file: prompts/gamma.md
`,
  'agents/alpha.md': '---\nname: alpha\n---\nYou are alpha.\nAnswer in one line.\n',
  'agents/beta.md': 'You are beta.\n',
  'prompts/gamma.md': 'You are gamma.\n',
  'skills/triage/SKILL.md': '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n',
};

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const text = (content: string | Uint8Array | undefined) => (content === undefined || typeof content === 'string' ? content : new TextDecoder().decode(content));
const filesAt = (w: Workspace, version = headOf(w)) => new Map([...volumeOf(w).get(version)!].map(([path, content]) => [path, text(content)!]));

async function versionRecord(w: Workspace, versionId: string) {
  const [row] = await db
    .select({ kind: configVersionPaths.authorKind, label: configVersionPaths.authorLabel, message: configVersionPaths.message })
    .from(configVersionPaths)
    .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)));
  return row ?? null;
}

async function storedOverrides(projectId: string) {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  return (row?.metadata as { experimental?: Record<string, unknown> } | null)?.experimental;
}

/** The operator route: the status and JSON body. */
async function operatorPut(projectId: string, feature: string, enabled: boolean | null) {
  const res = await app.request(`/v1/admin/api/projects/${projectId}/features`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ feature, enabled }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The compiled agent config of `w` at `version`, as a session at that version gets it. */
async function compiledAt(w: Workspace, version: string) {
  const [row] = await db.select().from(projects).where(eq(projects.projectId, w.projectId));
  return resolveCompiledAgentConfigForSession({ projectId: w.projectId, repoUrl: row!.repoUrl!, defaultBranch: row!.defaultBranch, manifestPath: 'kortix.yaml', gitAuthToken: null }, version);
}

describe('turning path_access on moves every agent into its own file', () => {
  test('one version by Kortix: each agent in agents/<name>.yaml with its prompt inline, the old files gone, the compiled config unchanged', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    const base = headOf(w);
    const compiledBefore = await compiledAt(w, base);

    const on = await operatorPut(w.projectId, 'path_access', true);
    expect(on).toMatchObject({ status: 200, body: { feature: 'path_access', override: true, enabled: true } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: true });

    // One version on top of the import.
    expect(volumeOf(w).size).toBe(2);
    const head = headOf(w);
    expect(head).not.toBe(base);
    expect(await versionRecord(w, head)).toEqual({ kind: 'system', label: 'Kortix', message: 'Move each agent into its own file' });

    const files = filesAt(w);
    expect(files.get('kortix.yaml')).toBe(`# Synthetic split fixture.
default_agent: alpha
imports:
  - agents/
skills:
  triage: skills/triage # kept in the root
`);
    expect(files.get('agents/alpha.yaml')).toBe(`agents:
  alpha:
    description: Answers questions.
    primary: true
    prompt: |
      You are alpha.
      Answer in one line.
    skills:
      - triage
    tools: "*"
`);
    expect(files.get('agents/beta.yaml')).toContain('    prompt: |\n      You are beta.\n');
    expect(files.get('agents/gamma.yaml')).toContain('    prompt: |\n      You are gamma.\n');
    for (const gone of ['agents/alpha.md', 'agents/beta.md', 'prompts/gamma.md', 'team/gamma.yaml']) expect(files.has(gone)).toBe(false);
    expect(files.has('skills/triage/SKILL.md')).toBe(true);

    // The agents compile at the new head exactly as at the old one: same JSON, same etag.
    const compiledAfter = await compiledAt(w, head);
    expect(JSON.parse(compiledAfter!).agent).toEqual(JSON.parse(compiledBefore!).agent);
    expect(agentConfigEtag(compiledAfter)).toBe(agentConfigEtag(compiledBefore));
    expect(Object.keys(JSON.parse(compiledAfter!).agent)).toEqual(expect.arrayContaining(['alpha', 'beta', 'gamma']));
    expect(JSON.parse(compiledAfter!).agent.alpha.prompt).toBe('You are alpha.\nAnswer in one line.\n');
  });

  test('off moves nothing back; on again saves no version', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    const split = headOf(w);
    const after = filesAt(w);

    expect((await operatorPut(w.projectId, 'path_access', false)).status).toBe(200);
    expect(headOf(w)).toBe(split);
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    expect(headOf(w)).toBe(split);
    expect(filesAt(w)).toEqual(after);
  });

  test('no volume head: 409 agent_split_no_volume_head on both routes, and the flag stays off', async () => {
    const w = await workspace('off');
    await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, w.projectId));

    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({ status: 409, body: { code: 'agent_split_no_volume_head' } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });

    // The project route, as the operator acting in the workspace.
    await insertIntoView(db, accountMembers, { userId: OPERATOR, accountId: w.accountId, accountRole: 'owner' });
    const res = await app.request(`/v1/projects/${w.projectId}/features`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ feature: 'path_access', enabled: true }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'agent_split_no_volume_head' });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });
  });

  test('an agent name that is not a file stem: 409 agent_name_not_file_stem, nothing saved, the flag stays off', async () => {
    const w = await workspace('on', { volume: { 'kortix.yaml': 'agents:\n  Bad.Name:\n    prompt: Hi.\n' } });
    const base = headOf(w);
    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({ status: 409, body: { code: 'agent_name_not_file_stem', agents: ['Bad.Name'] } });
    expect(headOf(w)).toBe(base);
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });
  });
});

describe('while path_access is on, the agent writers keep one file per agent', () => {
  const NEW_AGENT = { tools: 'all', behavior: { description: 'Synthetic new agent.', prompt: 'You are delta.\n' } };

  test('a new agent goes to agents/<name>.yaml with its prompt inline; the root is not written; no .md is made', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    const before = filesAt(w);

    const created = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/delta/config`, NEW_AGENT);
    expect(created.status).toBe(200);
    const after = filesAt(w);
    expect(after.get('agents/delta.yaml')).toBe('agents:\n  delta:\n    description: Synthetic new agent.\n    prompt: |\n      You are delta.\n    tools: "*"\n');
    expect(after.get('kortix.yaml')).toBe(before.get('kortix.yaml'));
    expect(after.has('agents/delta.md')).toBe(false);
    expect(await versionRecord(w, headOf(w))).toMatchObject({ kind: 'person' });

    // A prompt edit writes the prompt inline in the agent's own file.
    const edited = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/alpha/config`, { tools: 'all', skills: ['triage'], behavior: { primary: true, description: 'Answers questions.', prompt: 'You are alpha, edited.\n' } });
    expect(edited.status).toBe(200);
    const final = filesAt(w);
    expect(final.get('agents/alpha.yaml')).toContain('    prompt: |\n      You are alpha, edited.\n');
    expect(final.get('kortix.yaml')).toBe(before.get('kortix.yaml'));
    expect([...final.keys()].filter((path) => path.endsWith('.md') && path.startsWith('agents/'))).toEqual([]);
  });

  test('flag off: the same request writes the root and agents/<name>.md, as before', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    const created = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/delta/config`, NEW_AGENT);
    expect(created.status).toBe(200);
    const after = filesAt(w);
    expect(after.get('agents/delta.md')).toBe('You are delta.\n');
    expect(after.get('kortix.yaml')).toContain('  delta:\n    description: Synthetic new agent.\n    prompt_file: agents/delta.md\n');
    expect(after.has('agents/delta.yaml')).toBe(false);
  });
});
