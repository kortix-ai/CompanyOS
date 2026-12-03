/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the routes that name an agent or a skill apply the agent and
 * skill scope the file routes apply (`hiddenResourcesForRequest`). The
 * workspace: `helpers/agent-skill-scope-workspace.ts`.
 * - `GET agents/:name/config` and `GET agents/:name/capabilities`: an agent
 *   outside the caller's scope answers as an undeclared one, and the declared
 *   list leaves it out.
 * - `GET capabilities`: a skill outside the caller's scope is not in the
 *   catalog, and its SKILL.md description is not served.
 * - An in-scope member and the owner see every agent and skill.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { NOTES_DESCRIPTION, PDF_DESCRIPTION, WRITER_PROMPT, scopedWorkspace, type ScopedWorkspace } from './helpers/agent-skill-scope-workspace';

let w: ScopedWorkspace;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-config-reads-http');
  w = await scopedWorkspace('agent-skill-scope-config-reads');
});

afterAll(async () => {
  await w?.remove();
});

/** The answer for `name`, with the name replaced: a hidden agent must answer exactly as an unknown one. */
const neutral = (body: unknown, name: string) => JSON.parse(JSON.stringify(body).replaceAll(`"${name}"`, '"<name>"').replaceAll(`\\"${name}\\"`, '\\"<name>\\"'));
const projectSkills = (body: any) => (body.skills as Array<{ id: string; group: string; description: string | null }>).filter((s) => s.group === 'project');

describe('GET agents/:name/config', () => {
  test('a member scoped out of an agent gets the unknown-agent answer, and the declared list leaves it out', async () => {
    const hidden = await w.jsonAs('OUT', '/agents/writer/config');
    const unknown = await w.jsonAs('OUT', '/agents/ghost/config');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('agent_not_found');
    expect(unknown.body.error).not.toContain('writer');
    expect(hidden.status).toBe(404);
    expect(neutral(hidden.body, 'writer')).toEqual(neutral(unknown.body, 'ghost'));
    expect(JSON.stringify(hidden.body)).not.toContain('private');
  });

  test('an in-scope member and the owner get the agent and its prompt; an open agent stays readable to the scoped-out member', async () => {
    for (const who of ['IN', 'OWNER'] as const) {
      const res = await w.jsonAs(who, '/agents/writer/config');
      expect(res.status).toBe(200);
      expect(res.body.block.behavior.prompt).toBe(WRITER_PROMPT);
      const unknown = await w.jsonAs(who, '/agents/ghost/config');
      expect(unknown.body.error).toContain('writer');
    }
    const open = await w.jsonAs('OUT', '/agents/editor/config');
    expect(open.status).toBe(200);
    expect(open.body.block.behavior.prompt).toBe('You edit.\nCarefully.\n');
  });
});

describe('GET capabilities', () => {
  test('a member scoped out of a skill gets a catalog without it, on both catalog routes', async () => {
    const project = await w.jsonAs('OUT', '/capabilities');
    expect(project.status).toBe(200);
    expect(projectSkills(project.body)).toEqual([{ id: 'pdf', group: 'project', description: PDF_DESCRIPTION, feature_flag: null, available: true }] as any);
    expect(JSON.stringify(project.body)).not.toContain(NOTES_DESCRIPTION);
    const agent = await w.jsonAs('OUT', '/agents/editor/capabilities');
    expect(agent.status).toBe(200);
    expect(projectSkills(agent.body).map((s) => s.id)).toEqual(['pdf']);
  });

  test('a member scoped out of an agent gets the unknown-agent answer for its catalog', async () => {
    const hidden = await w.jsonAs('OUT', '/agents/writer/capabilities');
    const unknown = await w.jsonAs('OUT', '/agents/ghost/capabilities');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).not.toContain('writer');
    expect(hidden.status).toBe(404);
    expect(neutral(hidden.body, 'writer')).toEqual(neutral(unknown.body, 'ghost'));
  });

  test('an in-scope member and the owner get every skill and agent', async () => {
    for (const who of ['IN', 'OWNER'] as const) {
      const project = await w.jsonAs(who, '/capabilities');
      expect(projectSkills(project.body).map((s) => [s.id, s.description])).toEqual([['notes', NOTES_DESCRIPTION], ['pdf', PDF_DESCRIPTION]]);
      const agent = await w.jsonAs(who, '/agents/writer/capabilities');
      expect(agent.status).toBe(200);
      expect(projectSkills(agent.body).map((s) => s.id)).toEqual(['notes', 'pdf']);
    }
  });
});
