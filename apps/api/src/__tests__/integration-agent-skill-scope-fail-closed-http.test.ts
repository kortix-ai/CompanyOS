/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the agent and skill scope fails closed. When the scope applies to
 * the caller and a config the decision needs cannot be read, the file routes
 * hide every path, and the routes that name an agent or a skill hide every
 * agent and skill. The workspace: `helpers/agent-skill-scope-workspace.ts`
 * (OUT is scoped out of the `writer` agent and the `notes` skill).
 * - The config at a version cannot be read: no file at that version is listed,
 *   found or read, the old paths of the moved `writer` prompt and `notes`
 *   skill included. One warn line per request.
 * - The parent of a commit cannot be read: the commit's diff names no file.
 * - The head config cannot be read: no file is listed, read, archived or
 *   written, and every agent and skill answers as an undeclared one.
 * - The owner, who is not scoped, gets the same answers with the same broken
 *   config as with a readable one.
 * - A readable config gives the scoped answers it gave before.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { WRITER_PROMPT, scopedWorkspace, type ScopedWorkspace, type Who } from './helpers/agent-skill-scope-workspace';

const configSummary = await import('../projects/config-summary/service');
const resourceConfigAt = await import('../projects/lib/resource-config-at');
const commits = await import('../projects/git/commits');
const { logger } = await import('../lib/logger');

let w: ScopedWorkspace;
const restores: Array<() => void> = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-fail-closed-http');
  w = await scopedWorkspace('agent-skill-scope-fail-closed');
});

afterEach(() => {
  while (restores.length) restores.pop()!();
});

afterAll(async () => {
  await w?.remove();
});

/** Every config read at a version (a commit, a branch other than the default) fails. */
function versionConfigFails(): void {
  const spy = spyOn(resourceConfigAt, 'declaredResourcesAt').mockRejectedValue(new Error('synthetic version config outage'));
  restores.push(() => spy.mockRestore());
}

/** The head config read fails. */
function headConfigFails(): void {
  const spy = spyOn(configSummary, 'savedProjectConfig').mockRejectedValue(new Error('synthetic head config outage'));
  restores.push(() => spy.mockRestore());
}

/** The warn lines the scope writes, counted from here. */
function scopeWarnings(): () => number {
  const spy = spyOn(logger, 'warn');
  restores.push(() => spy.mockRestore());
  return () => spy.mock.calls.filter((call) => String(call[0]).startsWith('[resource-denier]')).length;
}

const listed = async (who: Who, query = '') => {
  const res = await w.jsonAs(who, `/files${query}`);
  expect(res.status).toBe(200);
  return (res.body as Array<{ path: string }>).map((f) => f.path).sort();
};

const OLD_FILES = ['README.md', 'agents/editor.md', 'docs/guide.md', 'kortix.yaml', 'lib/skills/notes/SKILL.md', 'prompts/writer.md'];
const HEAD_FILES = ['README.md', 'agents/editor.md', 'agents/writer.md', 'docs/guide.md', 'kortix.yaml', 'skills/notes/SKILL.md', 'skills/pdf/SKILL.md'];

describe('a readable config', () => {
  test('a scoped-out member gets the scoped answers: the hidden files at the version and at the head are left out', async () => {
    expect(await listed('OUT', '?ref=old')).toEqual(['README.md', 'agents/editor.md', 'docs/guide.md', 'kortix.yaml']);
    expect(await listed('OUT')).toEqual(['README.md', 'agents/editor.md', 'docs/guide.md', 'kortix.yaml', 'skills/pdf/SKILL.md']);
    expect((await w.jsonAs('OUT', '/files/content?path=prompts/writer.md&ref=old')).status).toBe(404);
    expect((await w.jsonAs('OUT', '/files/content?path=docs/guide.md&ref=old')).status).toBe(200);
    expect((await w.jsonAs('OUT', '/agents/editor/config')).status).toBe(200);
  });
});

describe('the config at a version cannot be read', () => {
  test('a scoped-out member gets no file at that version: not listed, not found, not read', async () => {
    versionConfigFails();
    const warnings = scopeWarnings();
    expect(await listed('OUT', '?ref=old')).toEqual([]);
    const folder = await w.jsonAs('OUT', '/files?ref=old&depth=1&path=prompts');
    expect([folder.status, folder.body.entries]).toEqual([200, []]);
    for (const path of ['prompts/writer.md', 'lib/skills/notes/SKILL.md', 'docs/guide.md']) {
      const res = await w.jsonAs('OUT', `/files/content?path=${path}&ref=old`);
      expect([path, res.status, res.body]).toEqual([path, 404, { error: 'File not found' }]);
    }
    const search = await w.jsonAs('OUT', '/files/search?q=writer&ref=old');
    expect([search.status, search.body.results]).toEqual([200, []]);
    // One warn line per request: six requests.
    expect(warnings()).toBe(6);
  });

  test("a commit's diff whose two config reads fail names no file and logs one warn line", async () => {
    versionConfigFails();
    const warnings = scopeWarnings();
    const res = await w.jsonAs('OUT', `/commits/${w.headSha}/diff`);
    expect(res.status).toBe(200);
    for (const path of ['agents/editor.md', 'kortix.yaml', 'writer', 'notes']) expect(res.body.patch ?? '').not.toContain(path);
    expect(warnings()).toBe(1);
  });

  test('the owner, who is not scoped, gets every file at the version', async () => {
    versionConfigFails();
    expect(await listed('OWNER', '?ref=old')).toEqual(OLD_FILES);
    const res = await w.jsonAs('OWNER', '/files/content?path=prompts/writer.md&ref=old');
    expect([res.status, res.body.content]).toEqual([200, 'You write. Old private prompt.\n']);
  });
});

describe("the parent of a commit cannot be read", () => {
  test("a scoped-out member's commit diff names no file", async () => {
    const spy = spyOn(commits, 'commitParents').mockRejectedValue(new Error('synthetic parent read outage'));
    restores.push(() => spy.mockRestore());
    const res = await w.jsonAs('OUT', `/commits/${w.headSha}/diff`);
    expect(res.status).toBe(200);
    for (const path of ['agents/editor.md', 'kortix.yaml', 'skills/pdf']) expect(res.body.patch ?? '').not.toContain(path);
  });
});

describe('the head config cannot be read', () => {
  test('a scoped-out member gets no file: not listed, not read, not archived', async () => {
    headConfigFails();
    const warnings = scopeWarnings();
    expect(await listed('OUT')).toEqual([]);
    for (const path of ['agents/writer.md', 'skills/notes/SKILL.md', 'docs/guide.md']) {
      const res = await w.jsonAs('OUT', `/files/content?path=${path}`);
      expect([path, res.status, res.body]).toEqual([path, 404, { error: 'File not found' }]);
    }
    const archive = await w.as('OUT', '/files/archive?path=docs');
    expect(archive.status).toBe(403);
    await archive.arrayBuffer();
    // One warn line per request: five requests.
    expect(warnings()).toBe(5);
  });

  test('every agent and skill answers as an undeclared one', async () => {
    headConfigFails();
    for (const name of ['writer', 'editor']) {
      const res = await w.jsonAs('OUT', `/agents/${name}/config`);
      expect([name, res.status, res.body.code]).toEqual([name, 404, 'agent_not_found']);
    }
    const catalog = await w.jsonAs('OUT', '/capabilities');
    expect(catalog.status).toBe(200);
    expect((catalog.body.skills as Array<{ group: string }>).filter((s) => s.group === 'project')).toEqual([]);
  });

  test('the owner, who is not scoped, gets every file, agent and skill', async () => {
    headConfigFails();
    versionConfigFails();
    expect(await listed('OWNER')).toEqual(HEAD_FILES);
    const prompt = await w.jsonAs('OWNER', '/files/content?path=agents/writer.md');
    expect([prompt.status, prompt.body.content]).toEqual([200, WRITER_PROMPT]);
    expect((await w.jsonAs('OWNER', '/agents/writer/config')).status).toBe(200);
  });

  // Last: on a scope that fails open this write lands on `main`.
  test("a scoped-out member's edit of a hidden agent's prompt is not written", async () => {
    headConfigFails();
    const bytes = Buffer.from(WRITER_PROMPT);
    const revision = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const res = await w.send('OUT', 'PUT', '/files/content', { path: 'agents/writer.md', ref: 'main', content: 'Overwritten.\n', expected_revision: revision });
    expect([res.status, res.body]).toEqual([404, { error: 'File not found' }]);
    restores.pop()!();
    const read = await w.jsonAs('OWNER', '/files/content?path=agents/writer.md');
    expect(read.body.content).toBe(WRITER_PROMPT);
  });
});
