/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): routes outside the agent editor that name an agent or a skill,
 * for a member-tier caller (`helpers/member-tier-workspace.ts`). IAM closes
 * to the member tier `editor` (no grant row) and `notes` (granted to the
 * manager). The project has the `channels` flag on.
 * - `GET agents/editor/feedback` from PLAIN answers as for an agent with no
 *   reactions, which is the answer for an unknown name. The owner gets the count.
 * - `POST agent-directory/editor/pause` from WRITER answers as for an unknown
 *   agent (404 `agent_not_found`), and `editor` stays active.
 * - `POST skills/remove` of `skills/notes` from WRITER answers as for a folder
 *   no skill registers (400 `Not a project skill folder`) and removes nothing.
 *   The owner removes it.
 * - `PATCH channels/bindings/:id` from WRITER does not route a channel to
 *   `editor`: 403 `agent_not_accessible`, as a trigger create answers, and the
 *   binding keeps no agent. The owner routes it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { chatChannelBindings, projectSessions, projects, sessionMessageReactions } from '@kortix/db';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
import { clearAuthorizeCaches } from '../iam/authorize';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace, type MemberTierWorkspace, type Who } from './helpers/member-tier-workspace';

const FILES: Record<string, string> = {
  'kortix.yaml': 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n',
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': '---\nname: notes\ndescription: The notes skill.\n---\nBody.\n',
};

let upstream: LocalGitUpstream;
let w: MemberTierWorkspace;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-member-by-name-http');
  upstream = createLocalGitUpstream('agent-skill-scope-by-name', FILES);
  w = await memberTierWorkspace('agent-skill-scope-by-name', upstream.repoUrl);
  await db.update(projects).set({ metadata: { experimental: { channels: true } } }).where(eq(projects.projectId, w.projectId));
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'notes', principalType: 'member', principalId: w.users.MANAGER, grantedBy: w.users.OWNER });
  clearAuthorizeCaches();
  // One 👍 on a reply of an `editor` thread.
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: sessionId, agentName: 'editor' });
  await db.insert(sessionMessageReactions).values({ accountId: w.accountId, projectId: w.projectId, sessionId, messageKey: 'reply:turn_1', userId: w.users.OWNER, emoji: '👍' });
});

afterAll(async () => {
  await w?.remove();
  upstream?.remove();
});

describe('a route that names an agent or a skill hides one IAM closes to the caller', () => {
  test('GET agents/editor/feedback: a member-tier caller gets the answer for an agent with no reactions, as for an unknown name; the owner gets the count', async () => {
    const feedback = async (who: Who, agent: string) => {
      const res = await w.jsonAs(who, `/agents/${agent}/feedback`);
      return [res.status, res.body];
    };
    expect(await feedback('OWNER', 'editor')).toEqual([200, { agent: 'editor', up: 1, down: 0, days: 30 }]);
    expect(await feedback('PLAIN', 'editor')).toEqual([200, { agent: 'editor', up: 0, down: 0, days: 30 }]);
    expect(await feedback('PLAIN', 'nobody')).toEqual([200, { agent: 'nobody', up: 0, down: 0, days: 30 }]);
  });

  test('POST agent-directory/editor/pause: a member-tier caller with trigger.update gets the answer for an unknown agent, and editor stays active', async () => {
    const pause = (agent: string) => w.send('WRITER', 'POST', `/agent-directory/${agent}/pause`, { paused: true });
    const hidden = await pause('editor');
    const unknown = await pause('nobody');
    expect([hidden.status, hidden.body]).toEqual([404, { error: 'No agent "editor" in this workspace.', code: 'agent_not_found' }]);
    expect([unknown.status, unknown.body.code]).toEqual([404, 'agent_not_found']);
    const listed = (await w.jsonAs('OWNER', '/agent-directory')).body.agents as Array<{ name: string; status: string }>;
    expect(listed.find((agent) => agent.name === 'editor')?.status).toBe('active');
  });

  test('POST skills/remove: a member-tier skill writer gets the answer for a folder no skill registers, and the folder stays; the owner removes it', async () => {
    const remove = (who: Who, folder: string) => w.send(who, 'POST', '/skills/remove', { folder, confirm: true });
    const before = upstream.tip();
    const hidden = await remove('WRITER', 'skills/notes');
    const unknown = await remove('WRITER', 'skills/nothing');
    expect([hidden.status, hidden.body]).toEqual([400, { error: 'Not a project skill folder' }]);
    expect([unknown.status, unknown.body]).toEqual([400, { error: 'Not a project skill folder' }]);
    expect(upstream.tip()).toBe(before);
    const removed = await remove('OWNER', 'skills/notes');
    expect([removed.status, removed.body.removed]).toEqual([200, ['skills/notes/SKILL.md']]);
  });

  test('PATCH channels/bindings/:id: a member-tier connector writer gets 403 agent_not_accessible for editor, and the binding keeps no agent; the owner routes the channel to editor', async () => {
    const [binding] = await db
      .insert(chatChannelBindings)
      .values({ platform: 'slack', platformTeamId: 'T0SCOPETEST', channelId: 'C0SCOPETEST', projectId: w.projectId })
      .returning({ bindingId: chatChannelBindings.bindingId });
    const bindingId = binding!.bindingId;
    const route = (who: Who, agentName: string) => w.send(who, 'PATCH', `/channels/bindings/${bindingId}`, { agentName });
    const agentOf = async () => (await db.select({ agentName: chatChannelBindings.agentName }).from(chatChannelBindings).where(eq(chatChannelBindings.bindingId, bindingId)))[0]?.agentName ?? null;
    const refused = await route('WRITER', 'editor');
    expect([refused.status, refused.body.code]).toEqual([403, 'agent_not_accessible']);
    expect(await agentOf()).toBeNull();
    const routed = await route('OWNER', 'editor');
    expect(routed.status).toBe(200);
    expect(await agentOf()).toBe('editor');
  });
});
