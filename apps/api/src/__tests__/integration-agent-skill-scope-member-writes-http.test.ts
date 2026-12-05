/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the routes that name an agent or a skill, for a member-tier
 * caller (`helpers/member-tier-workspace.ts`). The one grant row gives the
 * `notes` skill to the manager. IAM closes to a member-tier caller every
 * agent, which no grant row names, and `notes`.
 * - A route that writes by agent name hides only an agent the head config
 *   declares and IAM closes (`hiddenResourcesForWrite`). WRITER, a member
 *   with `project.agent.write` and `project.model.write` through a custom
 *   role, creates an agent the head config does not declare, and clears the
 *   stale model pin of one. A declared agent IAM closes to WRITER answers as
 *   an undeclared one and is not written. When the head config cannot decide
 *   the scope, every agent IAM closes is hidden, declared or not.
 * - A route that names a skill hides a skill IAM closes: the capabilities
 *   catalog leaves `notes` out for a member-tier caller.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { accountModelPreferences } from '@kortix/db';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
import { clearAuthorizeCaches } from '../iam/authorize';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace, type MemberTierWorkspace, type Who } from './helpers/member-tier-workspace';

const resourceConfigAt = await import('../projects/lib/resource-config-at');

const WRITER_PROMPT = 'You write. Private prompt.\n';
const skillFile = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\nBody.\n`;
const FILES: Record<string, string> = {
  'kortix.yaml': 'default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n  pdf: skills/pdf\n',
  'agents/writer.md': WRITER_PROMPT,
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': skillFile('notes'),
  'skills/pdf/SKILL.md': skillFile('pdf'),
};
const PIN = 'synthetic/pinned-model';

let upstream: LocalGitUpstream;
let w: MemberTierWorkspace;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-member-writes-http');
  upstream = createLocalGitUpstream('agent-skill-scope-member-writes', FILES);
  w = await memberTierWorkspace('agent-skill-scope-member-writes', upstream.repoUrl);
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'notes', principalType: 'member', principalId: w.users.MANAGER, grantedBy: w.users.OWNER });
  clearAuthorizeCaches();
});

afterAll(async () => {
  await w?.remove();
  upstream?.remove();
});

const putConfig = (name: string, prompt: string) => w.send('WRITER', 'PUT', `/agents/${name}/config`, { behavior: { prompt } });
const promptOf = async (name: string) => {
  const res = await w.jsonAs('OWNER', `/agents/${name}/config`);
  return [res.status, res.body.block?.behavior?.prompt ?? null];
};

describe('a route that writes by agent name hides only an agent the head config declares and IAM closes', () => {
  test('PUT agents/:name/config: a member-tier agent writer creates an agent the head config does not declare', async () => {
    const created = await putConfig('drafter', 'You draft.\n');
    expect([created.status, created.body.ok, created.body.agent]).toEqual([200, true, 'drafter']);
    expect(await promptOf('drafter')).toEqual([200, 'You draft.\n']);
  });

  test('PUT agents/:name/config: a declared agent IAM closes to the writer answers 404 agent_not_found and is not written', async () => {
    const hidden = await putConfig('writer', 'Overwritten.\n');
    expect([hidden.status, hidden.body.code]).toEqual([404, 'agent_not_found']);
    expect(JSON.stringify(hidden.body)).not.toContain('Private');
    expect(await promptOf('writer')).toEqual([200, WRITER_PROMPT]);
  });

  test('DELETE model-defaults: a member-tier model writer clears the stale pin of an agent the head config does not declare, and keeps the pin of a declared agent IAM closes', async () => {
    await db.insert(accountModelPreferences).values(
      ['retired-bot', 'writer'].map((agent) => ({ accountId: w.accountId, scope: 'agent', scopeKey: agent, projectId: w.projectId, model: PIN })),
    );
    const ownerPins = async () => (await w.jsonAs('OWNER', '/model-defaults')).body.agentDefaults;
    expect(await ownerPins()).toEqual({ 'retired-bot': PIN, writer: PIN });
    for (const agentName of ['retired-bot', 'writer']) {
      const res = await w.send('WRITER', 'DELETE', `/model-defaults?scope=agent&agentName=${agentName}`);
      expect([agentName, res.status, res.body]).toEqual([agentName, 200, { ok: true, scope: 'agent', agentName }]);
    }
    expect(await ownerPins()).toEqual({ writer: PIN });
  });

  test('the head config cannot decide the scope: every agent IAM closes to the writer answers 404, declared or not, and nothing is written', async () => {
    const undecided = spyOn(resourceConfigAt, 'headDeclaredResources').mockImplementation(() => {
      throw new resourceConfigAt.UndecidedScopeError('synthetic undecided head config');
    });
    try {
      for (const name of ['writer', 'another-bot']) {
        const res = await putConfig(name, 'Overwritten.\n');
        expect([name, res.status, res.body.code]).toEqual([name, 404, 'agent_not_found']);
      }
    } finally {
      undecided.mockRestore();
    }
    expect(await promptOf('writer')).toEqual([200, WRITER_PROMPT]);
    expect((await w.jsonAs('OWNER', '/agents/another-bot/config')).status).toBe(404);
  });
});

describe('a route that names a skill hides a skill IAM closes', () => {
  test('GET capabilities: a member-tier caller does not get the skill granted to the manager; the manager does', async () => {
    const projectSkills = async (who: Who) => {
      const res = await w.jsonAs(who, '/capabilities');
      expect([who, res.status]).toEqual([who, 200]);
      return (res.body.skills as Array<{ group: string; id: string }>).filter((s) => s.group === 'project').map((s) => s.id);
    };
    expect(await projectSkills('PLAIN')).toEqual(['pdf']);
    expect(await projectSkills('MANAGER')).toEqual(['notes', 'pdf']);
  });
});
