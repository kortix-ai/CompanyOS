import { expect, test } from 'bun:test';
import { agentProfiles } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { createAutomergeWorld } from './helpers/automerge-world';

test('manual merge honors the origin review policy while a person can still decide', async () => {
  const world = await createAutomergeWorld('review-manual');
  const projectId = world.project.project_id;
  const path = `/v1/projects/${projectId}/change-requests`;
  try {
    const author = await world.session('reviewer', world.MANAGER);
    const other = await world.session('builder', world.MANAGER);
    const sessionKey = async (sessionId: string) =>
      (
        await createAccountToken({
          accountId: world.project.account_id,
          userId: world.MANAGER,
          projectId,
          sessionId,
          name: 'review-test',
        })
      ).secretKey;
    const submitter = await sessionKey(author.sessionId);
    const agent = await sessionKey(other.sessionId);
    const person = await world.personToken(world.MANAGER);
    await db.insert(agentProfiles).values({ projectId, agentName: 'reviewer', reviewPolicy: { mode: 'human' } });
    for (const mode of ['human', 'agent', 'automatic']) {
      await db.update(agentProfiles).set({ reviewPolicy: { mode } }).where(eq(agentProfiles.projectId, projectId));
      await world.pushBranch(author.branch, { [mode + '.txt']: 'Review this change.\n' });
      const opened = await world.post(path, submitter, { title: mode, head_ref: author.branch });
      expect(opened.status).toBe(201);
      const cr = (await opened.json()) as { number: number; origin_session_id: string };
      expect(cr.origin_session_id).toBe(author.sessionId);
      const merge = (token: string) => world.post(`${path}/${cr.number}/merge`, token, {});
      const before = world.tip('main');
      const decision = await merge(agent);
      if (mode === 'automatic') {
        expect(decision.status).toBe(200);
      } else {
        expect(decision.status).toBe(403);
        expect(await decision.json()).toMatchObject({ code: 'CR_REVIEW_REQUIRED' });
        expect(world.tip('main')).toBe(before);
        expect((await merge(person)).status).toBe(200);
      }
    }
  } finally {
    await world.remove();
  }
});
