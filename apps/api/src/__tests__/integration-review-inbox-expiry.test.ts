import { expect, test } from 'bun:test';
import { accounts, projects, reviewEvents, reviewInboxItems, reviewRevisions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db, withDbTransaction } from '../shared/db';
import { expireReviewInboxItems } from '../projects/review-inbox-expiry';

test('maintenance expires only overdue low-risk reviews in enabled workspaces once', async () => {
  const rollback = new Error('Roll back the test fixture');
  await expect(
    withDbTransaction(async () => {
      const accountId = crypto.randomUUID();
      const projectId = crypto.randomUUID();
      await db.insert(accounts).values({ accountId, name: 'Expiry' });
      await db
        .insert(projects)
        .values({ accountId, projectId, name: 'Expiry', repoUrl: 'https://example.test/repo.git' });
      const past = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 60_000);
      const seed = async (phase: string, risk: string, expiresAt: Date, subject?: string) => {
        const id = crypto.randomUUID();
        await db.insert(reviewInboxItems).values({
          id,
          accountId,
          projectId,
          sourceKey: id,
          subjectKey: subject ?? id,
          kind: 'output',
          ask: 'Check the result',
          originAgent: 'editor',
          phase,
          risk,
          expiresAt,
          mainVisual: { type: 'image' },
        });
        await db.insert(reviewRevisions).values({ itemId: id, revision: 1, ask: 'Check the result' });
        return id;
      };
      const pending = await seed('human_review', 'low', past);
      const agent = await seed('agent_review', 'low', past);
      const changes = await seed('changes_requested', 'low', past);
      await seed('agent_review', 'low', future);
      await seed('human_review', 'high', past);
      await seed('human_review', 'low', future);
      await seed('done', 'low', past);
      expect(await expireReviewInboxItems()).toBe(0);
      await db
        .update(projects)
        .set({ metadata: { experimental: { review_v2: true } } })
        .where(eq(projects.projectId, projectId));
      expect(await expireReviewInboxItems()).toBe(3);
      // An expired reviewer job must release the unique subject slot.
      await seed('agent_review', 'low', future, agent);
      expect(await expireReviewInboxItems()).toBe(0);
      const events = await db
        .select({ item: reviewEvents.itemId })
        .from(reviewEvents)
        .where(eq(reviewEvents.eventType, 'expired'));
      expect(events.map((row) => row.item).sort()).toEqual([agent, changes, pending].sort());
      throw rollback;
    }),
  ).rejects.toBe(rollback);
});
