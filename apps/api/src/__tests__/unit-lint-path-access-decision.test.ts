/**
 * `kortix-api/path-access-decision` (apps/api/eslint.config.mjs): outside the
 * access seam (iam/path-access.ts) and the files that define what it reads, a
 * config write action or a `folderAccess` call is an error. Runs the real
 * config on virtual files, so it also proves the rule is enabled. This is the
 * planted-violation check of Drive-style Access Plan task A0.4.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { ESLint } from 'eslint';

const API = join(import.meta.dir, '../..');
const eslint = new ESLint({ cwd: API });

async function hits(code: string, file = 'projects/routes/zz-probe.ts'): Promise<number> {
  const [result] = await eslint.lintText(code, { filePath: join(API, 'src', file) });
  return result!.messages.filter((m) => m.ruleId === 'kortix-api/path-access-decision').length;
}

describe('kortix-api/path-access-decision: fails', () => {
  test('a route that asserts a config write action by name', async () => {
    for (const name of ['PROJECT_AGENT_WRITE', 'PROJECT_SKILL_WRITE', 'PROJECT_FILE_WRITE']) {
      const code = `import { PROJECT_ACTIONS } from '../../iam/actions';\nawait assertProjectAction(c, id, PROJECT_ACTIONS.${name});`;
      expect(await hits(code)).toBe(1);
    }
  });

  test('the same action by value, or by a computed key', async () => {
    expect(await hits("await authorize(actor, 'project.agent.write', scope);")).toBe(1);
    expect(await hits("const a = ['project.skill.write', 'project.file.write'];")).toBe(2);
    expect(await hits("const a = PROJECT_ACTIONS['PROJECT_FILE_WRITE'];")).toBe(1);
  });

  test('a call of folderAccess, by name or as a member', async () => {
    expect(await hits("import { folderAccess } from '../../drives/folders';\nfolderAccess(grants, subject, '/Team');")).toBe(1);
    expect(await hits("const f = await import('../../drives/folders');\nf.folderAccess(grants, subject, '/Team');")).toBe(1);
  });

  test('a module outside projects/ is checked too', async () => {
    expect(await hits("check(PROJECT_ACTIONS.PROJECT_FILE_WRITE);", 'connectors/zz-probe.ts')).toBe(1);
    expect(await hits("folderAccess(grants, subject, '/Memory');", 'memory/zz-probe.ts')).toBe(1);
  });

  test('each use counts once, so the recorded count is per file', async () => {
    expect(await hits('a(PROJECT_ACTIONS.PROJECT_AGENT_WRITE);\nb(PROJECT_ACTIONS.PROJECT_AGENT_WRITE);')).toBe(2);
  });
});

describe('kortix-api/path-access-decision: passes', () => {
  test('pathLevel and the other actions', async () => {
    expect(await hits("import { pathLevel } from '../../iam/path-access';\npathLevel(facts, 'config', 'agents/a.yaml');")).toBe(0);
    expect(await hits("await assertProjectAction(c, id, PROJECT_ACTIONS.PROJECT_FILE_READ);\nawait authorize(actor, 'project.gitops.push', scope);")).toBe(0);
  });

  test('a type that names an action', async () => {
    expect(await hits("type W = 'project.file.write' | 'project.agent.write';")).toBe(0);
    expect(await hits('type W = typeof PROJECT_ACTIONS.PROJECT_FILE_WRITE;')).toBe(0);
  });

  test('every home', async () => {
    const use = "a(PROJECT_ACTIONS.PROJECT_FILE_WRITE);\nb('project.agent.write');\nfolderAccess(g, s, '/x');";
    for (const home of ['iam/path-access.ts', 'drives/folders.ts', 'iam/actions.ts', 'iam/agent-grant-ceiling.ts', 'projects/change-request-policy.ts']) {
      expect(await hits(use, home)).toBe(0);
    }
  });

  test('the limits the rule states: an action built from parts passes', async () => {
    expect(await hits("const kind = 'agent';\nauthorize(actor, `project.${kind}.write`, scope);")).toBe(0);
    expect(await hits("authorize(actor, 'project.' + kind + '.write', scope);")).toBe(0);
  });
});
