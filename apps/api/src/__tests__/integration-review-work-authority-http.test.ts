import { afterAll, beforeAll, expect, test } from 'bun:test';
import { projectSessions, reviewItems, sessionLifecycleCommands } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAutomergeWorld, FAKE_GITHUB_TOKEN, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
let owner: string, manager: string, path: string, sessionId: string, ref: string;
beforeAll(async () => {
  world = await createAutomergeWorld('work-review-authority');
  await world.setFlag(true, 'review_outcome');
  const session = await world.session('builder', world.OWNER);
  sessionId = session.sessionId;
  owner = await world.personToken(world.OWNER);
  manager = await world.personToken(world.MANAGER);
  path = `/v1/projects/${world.project.project_id}/review/items`;
  ref = await world.pushBranch(session.branch, {
    'notes.txt': 'A draft.',
    'cover.png': 'image',
    'agents/helper.md': 'Instructions.',
    'app.ts': 'export const status = true;',
    'private.txt': FAKE_GITHUB_TOKEN,
  });
});
afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
  await world.remove();
});

async function submit(file: string, risk = 'none') {
  const response = await world.post(path, owner, {
    kind: 'output',
    title: 'Review the draft',
    session_id: sessionId,
    risk,
    work: { key: crypto.randomUUID(), next: 'Update the draft', files: [{ path: file, ref }] },
  });
  const item = (await response.json()) as { review_item_id: string; risk: string };
  expect(response.status, JSON.stringify(item)).toBe(201);
  return item;
}

test('a manager can read the review without being able to prompt its private session', async () => {
  const item = await submit('notes.txt');
  const url = path + '/' + item.review_item_id;
  const act = (verdict: string) =>
    world.post(url + '/act', manager, { key: crypto.randomUUID(), revision: 1, verdict, feedback: 'Review this.' });
  const takeover = await act('takeover');
  expect(takeover.status).toBe(403);
  const detail = await world.get(url, manager);
  expect(detail).toMatchObject({ review_item: { metadata: { work: { can_takeover: false } } } });
  // A prior assignment does not grant permission after the session becomes private.
  await db
    .update(reviewItems)
    .set({ metadata: sql`jsonb_set(${reviewItems.metadata}, '{work,reviewer_id}', to_jsonb(${world.MANAGER}::text))` })
    .where(eq(reviewItems.reviewItemId, item.review_item_id));
  for (const action of ['ask', 'comment', 'approve', 'changes']) expect((await act(action)).status).toBe(403);
  expect((await act('reject')).status).toBe(200);
  expect(
    await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId)),
  ).toHaveLength(0);
});

test('the server classifies pinned evidence independently of a reported low risk', async () => {
  expect((await submit('app.ts', 'low')).risk).toBe('high');
  expect((await submit('agents/helper.md')).risk).toBe('high');
  expect((await submit('private.txt')).risk).toBe('high');
  expect((await submit('notes.txt')).risk).toBe('low');
  // A picture needs a person, and is not a risk.
  expect((await submit('cover.png')).risk).toBe('none');
});

test('an authorized reviewer can still ask a question and approve the same revision', async () => {
  const item = await submit('notes.txt');
  for (const verdict of ['ask', 'approve']) {
    const response = await world.post(path + '/' + item.review_item_id + '/act', owner, {
      key: crypto.randomUUID(),
      revision: 1,
      verdict,
      feedback: 'Review this draft.',
    });
    expect(response.status).toBe(200);
  }
  const queued = await db
    .select()
    .from(sessionLifecycleCommands)
    .where(eq(sessionLifecycleCommands.sessionId, sessionId));
  expect(queued).toHaveLength(2);
  expect(queued.every((row) => row.actorUserId === world.OWNER)).toBe(true);
});

test('handoff checks prompt access again and transfers decision rights exactly once', async () => {
  const item = await submit('notes.txt');
  const url = path + '/' + item.review_item_id;
  const lookup = () => world.get(url + '?reviewer_ids=' + world.MANAGER, owner);
  const handoff = () =>
    world.post(url + '/act', owner, { key: 'transfer', revision: 1, verdict: 'reassign', reviewer_id: world.MANAGER });
  const share = (visibility: 'private' | 'project') =>
    db.update(projectSessions).set({ visibility }).where(eq(projectSessions.sessionId, sessionId));
  try {
    await share('project');
    expect(await lookup()).toMatchObject({
      review_item: { metadata: { work: { eligible_reviewer_ids: [world.MANAGER] } } },
    });
    await share('private');
    expect((await handoff()).status).toBe(403);
    await share('project');
    expect((await handoff()).status).toBe(200);
    expect((await handoff()).status).toBe(200);
    const detail = await world.get(url, manager);
    expect(detail).toMatchObject({
      review_item: {
        metadata: {
          work: {
            can_act: true,
            reviewer_id: world.MANAGER,
            events: [
              { kind: 'submitted' },
              {
                kind: 'reassign',
                actor_id: world.OWNER,
                previous_reviewer_id: world.OWNER,
                reviewer_id: world.MANAGER,
              },
            ],
          },
        },
      },
    });
    const reject = (token: string) => world.post(url + '/act', token, { key: 'deny', revision: 1, verdict: 'reject' });
    expect((await reject(owner)).status).toBe(403);
    expect((await reject(manager)).status).toBe(200);
  } finally {
    await share('private');
  }
});

test('with review_outcome off, a new output answers 403 feature_disabled and an output submitted before can still be decided', async () => {
  const item = await submit('notes.txt');
  await world.setFlag(false, 'review_outcome');
  try {
    const submitted = await world.post(path, owner, {
      kind: 'output',
      title: 'Review the draft',
      session_id: sessionId,
      work: { key: crypto.randomUUID(), next: 'Update the draft', files: [{ path: 'notes.txt', ref }] },
    });
    expect(submitted.status).toBe(403);
    expect(await submitted.json()).toMatchObject({ code: 'feature_disabled', feature: 'review_outcome' });
    const acted = await world.post(path + '/' + item.review_item_id + '/act', owner, {
      key: crypto.randomUUID(),
      revision: 1,
      verdict: 'approve',
    });
    expect(acted.status).toBe(200);
    expect(await acted.json()).toMatchObject({ status: 'approved' });
  } finally {
    await world.setFlag(true, 'review_outcome');
  }
});
