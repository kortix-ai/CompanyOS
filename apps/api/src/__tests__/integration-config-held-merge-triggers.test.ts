/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the merge of a held config change asks
 * the merging person the agent checks of the trigger routes, for each
 * trigger the merged config adds or changes (Config Volume Plan P4.4).
 *
 * - A new trigger, or one whose handler agent (`default` resolved by each
 *   side's own `default_agent`), type, App target, session mode or pinned
 *   session changes: the person must be able to run its handler agent, or
 *   read its pinned session and run that session's agent. A refusal answers 403
 *   `agent_not_accessible` with the trigger routes' action
 *   (`project.trigger.create` or `project.trigger.update`), saves nothing
 *   and leaves the request open. It names the trigger only when the change
 *   writes the file that declares it, and never a pinned session's agent.
 * - A trigger the change does not add or change (a new prompt alone), and a
 *   removed one, ask nothing.
 * - The check runs on the config each save attempt makes: a retry after
 *   another write moved the head asks again on the new head.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { parse as parseYaml } from 'yaml';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { eq } = await import('drizzle-orm');
const { changeRequests, projectSessions } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { upsertResourceGrant } = await import('../iam');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-merge-triggers');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldt-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-merge-triggers.test.ts');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

/** The answer of a held write: 202 and the held fields. Its change request. */
function expectHeld(r: { status: number; body: Record<string, unknown> }) {
  expect(r).toMatchObject({ status: 202, body: { held: true } });
  return r.body.change_request as { cr_id: string; number: number };
}

const triggersPath = (w: Workspace, rest = '') => `/v1/projects/${w.projectId}/triggers${rest}`;
const mergePath = (w: Workspace, crId: string) => fx.changeRequestsPath(w, `/${crId}/merge`);

/** `wide` granted to the owner alone: an explicit grant closes it to every other person, the Manager role included. */
async function closeWide(w: Workspace) {
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'wide', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
}

/**
 * The merging person: every Manager action (a custom role, so an agent no
 * grant names is closed to them) and a grant of `worker`. They may run
 * `worker`, never `wide`.
 */
async function merger(w: Workspace) {
  const person = await fx.personWithout(w, []);
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: person.userId, grantedBy: w.owner });
  return person;
}

/** A cron trigger entry of kortix.yaml; `extra` adds its own lines (each indented 4 spaces). */
const cronTrigger = (slug: string, ...extra: string[]) =>
  [`  - slug: ${slug}`, '    type: cron', '    cron: "0 9 * * *"', '    prompt: synthetic', ...extra.map((line) => `    ${line}`), ''].join('\n');

/** The status of request `crId`. */
async function statusOf(crId: string): Promise<string> {
  return (await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, crId)))[0]!.status;
}

/** The agent trigger `slug` names in kortix.yaml at the head of `w` (`agent`, or `run.agent`), or null when no trigger has that slug. */
function triggerAgentAtHead(w: Workspace, slug: string, file = 'kortix.yaml'): string | null | undefined {
  const parsed = parseYaml(fx.fileAtHead(w, file) ?? '') as { triggers?: Array<{ slug?: string; agent?: string; run?: { agent?: string } }> } | null;
  const entry = (parsed?.triggers ?? []).find((t) => t.slug === slug);
  return entry ? (entry.agent ?? entry.run?.agent) : null;
}

/** An agent session on `w` that may not automerge writes `files` on the head over POST /config/changes: held (202). The request's id. */
async function holdConfig(w: Workspace, launcher: string, files: Record<string, string>, removes: string[] = []): Promise<string> {
  const { bearer } = await fx.agentSession(w, launcher, ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.agent.write']);
  const r = await call(bearer, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, {
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes,
    base: fx.headOf(w),
    message: 'synthetic: held',
  });
  return expectHeld(r).cr_id;
}

/** A session of `agent` on `w` started by `createdBy`, with `visibility`: a session a trigger can pin. */
async function sessionOf(w: Workspace, agent: string, createdBy: string, visibility: 'private' | 'project') {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: agent, createdBy, visibility });
  return sessionId;
}

describe('the merge asks the merging person the agent checks the trigger routes ask, for each trigger the merged config adds or changes', () => {
  test("an agent's held trigger that starts wide: a person who may merge and create triggers but may not run wide gets 403 agent_not_accessible, nothing saved, the request open; the owner, who may run wide, merges it into the new version", async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.trigger.create', 'project.gitops.read']);
    const cr = expectHeld(await call(bearer, 'POST', triggersPath(w), { name: 'side-wide', type: 'change_request', prompt_template: 'synthetic', agent: 'wide' }));
    await closeWide(w);
    const person = await merger(w);
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', mergePath(w, cr.cr_id), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(refused.body.message)).toContain('trigger "side-wide"');
    expect(String(refused.body.message)).toContain('wide agent');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(cr.cr_id)).toBe('open');
    expect((await fx.heldFiles(cr.cr_id)).map((f) => f.path)).toEqual(['kortix.yaml']);

    expect((await call(w, 'POST', mergePath(w, cr.cr_id), {})).status).toBe(200);
    expect(await statusOf(cr.cr_id)).toBe('merged');
    expect(triggerAgentAtHead(w, 'side-wide')).toBe('wide');
  });

  test('a held change that repoints an existing trigger to wide: the person gets 403 agent_not_accessible for project.trigger.update, nothing saved; the owner merges it', async () => {
    const { w, writers } = await fx.served({}, {}, `${ROSTER}triggers:\n${cronTrigger('side-cron', 'agent: worker')}`);
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.trigger.update', 'project.gitops.read']);
    const cr = expectHeld(await call(bearer, 'PATCH', triggersPath(w, '/side-cron'), { agent: 'wide' }));
    expect(triggerAgentAtHead(w, 'side-cron')).toBe('worker');
    await closeWide(w);
    const person = await merger(w);
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', mergePath(w, cr.cr_id), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.update' } });
    expect(String(refused.body.message)).toContain('trigger "side-cron"');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(cr.cr_id)).toBe('open');

    expect((await call(w, 'POST', mergePath(w, cr.cr_id), {})).status).toBe(200);
    expect(triggerAgentAtHead(w, 'side-cron')).toBe('wide');
  });

  test("a held trigger pinned to a session of wide that the person may read: 403; one pinned to a session the person may not open: 403, naming neither the session's agent nor its existence; the owner merges the first", async () => {
    const { w, writers } = await fx.served();
    await closeWide(w);
    const person = await merger(w);
    const shared = await sessionOf(w, 'wide', w.owner, 'project');
    const ownersOnly = await sessionOf(w, 'worker', w.owner, 'private');
    // The session read route: the person reads the shared session, not the owner's private one.
    expect((await call(person.bearer, 'GET', `/v1/projects/${w.projectId}/sessions/${shared}`)).status).toBe(200);
    expect((await call(person.bearer, 'GET', `/v1/projects/${w.projectId}/sessions/${ownersOnly}`)).status).toBe(404);
    const pinnedTo = (sessionId: string) => ({ 'kortix.yaml': `${ROSTER}triggers:\n${cronTrigger('side-pinned', 'session_mode: pinned', `session_id: ${sessionId}`)}` });
    const toShared = await holdConfig(w, writers.ownerId, pinnedTo(shared));
    const toPrivate = await holdConfig(w, writers.ownerId, pinnedTo(ownersOnly));
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const agentRefused = await call(person.bearer, 'POST', mergePath(w, toShared), {});
    expect(agentRefused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(agentRefused.body.message)).toContain('trigger "side-pinned"');
    expect(String(agentRefused.body.message)).toContain('a session whose agent you may not run');
    const sessionRefused = await call(person.bearer, 'POST', mergePath(w, toPrivate), {});
    expect(sessionRefused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(sessionRefused.body.message)).toContain('a session you may not open');
    expect(String(sessionRefused.body.message)).not.toContain('worker');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect([await statusOf(toShared), await statusOf(toPrivate)]).toEqual(['open', 'open']);

    expect((await call(w, 'POST', mergePath(w, toShared), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain(`session_id: ${shared}`);
  });

  test('a held change that touches no trigger, and one that removes a trigger, ask no agent check: the person merges both while the config holds triggers that start wide', async () => {
    const { w, writers } = await fx.served({}, {}, `${ROSTER}triggers:\n${cronTrigger('side-wide-cron', 'agent: wide')}${cronTrigger('side-gone', 'agent: wide')}`);
    await closeWide(w);
    const person = await merger(w);
    const untouched = await holdConfig(w, writers.ownerId, { 'prompts/notes.md': 'Synthetic notes.\n' });
    const removed = await holdConfig(w, writers.ownerId, { 'kortix.yaml': `${ROSTER}triggers:\n${cronTrigger('side-wide-cron', 'agent: wide')}` });

    expect((await call(person.bearer, 'POST', mergePath(w, untouched), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'prompts/notes.md')).toBe('Synthetic notes.\n');
    expect((await call(person.bearer, 'POST', mergePath(w, removed), {})).status).toBe(200);
    expect(triggerAgentAtHead(w, 'side-gone')).toBeNull();
    expect(triggerAgentAtHead(w, 'side-wide-cron')).toBe('wide');
  });

  test("the head moves during the merge and makes wide the default agent: the save's retry asks again on the new head, so a held trigger that starts the default agent answers 403; the owner's merge lands it", async () => {
    // team.yaml holds the triggers, so the other write to kortix.yaml moves no path of the held change.
    const IMPORTING = `imports: [team.yaml]\n${ROSTER}`;
    const { w, writers } = await fx.served({}, { 'kortix.yaml': IMPORTING, 'team.yaml': 'triggers: []\n' });
    await closeWide(w);
    const person = await merger(w);
    const crId = await holdConfig(w, writers.ownerId, { 'team.yaml': `triggers:\n${cronTrigger('side-default')}` });
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (!other) other = fake.land(volumeId, { 'kortix.yaml': IMPORTING.replace('default_agent: worker', 'default_agent: wide') });
    };
    const mark = fake.writes.length;

    // The first attempt, on the base, passes: the default agent is worker there.
    const refused = await call(person.bearer, 'POST', mergePath(w, crId), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(refused.body.message)).toContain('trigger "side-default"');
    expect(String(refused.body.message)).toContain('wide agent');
    expect(fx.commitsSince(mark).map((x) => x.outcome)).toEqual(['head_moved']);
    expect(fx.headOf(w)).toBe(other!);
    expect(await statusOf(crId)).toBe('open');

    expect((await call(w, 'POST', mergePath(w, crId), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'team.yaml')).toContain('slug: side-default');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('default_agent: wide');
  });

  test("a held change that only makes wide the default agent changes what a trigger of team.yaml without its own agent starts: 403 agent_not_accessible for project.trigger.update, naming neither the trigger nor the agent (the change does not write team.yaml); the owner merges it", async () => {
    const IMPORTING = `imports: [team.yaml]\n${ROSTER}`;
    const { w, writers } = await fx.served({}, { 'kortix.yaml': IMPORTING, 'team.yaml': `triggers:\n${cronTrigger('side-default-cron')}` });
    await closeWide(w);
    const person = await merger(w);
    const crId = await holdConfig(w, writers.ownerId, { 'kortix.yaml': IMPORTING.replace('default_agent: worker', 'default_agent: wide') });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', mergePath(w, crId), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.update' } });
    expect(String(refused.body.message)).toContain('changes a trigger. It starts an agent you may not run.');
    expect(String(refused.body.message)).not.toContain('side-default-cron');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    expect((await call(w, 'POST', mergePath(w, crId), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('default_agent: wide');
  });

  test('a held change that changes only the type, the session mode, the App target or the pinned session of a trigger asks again (403 for project.trigger.update, nothing saved); one that changes only its prompt asks nothing', async () => {
    const { w, writers } = await fx.served();
    await closeWide(w);
    const person = await merger(w);
    const shared = await sessionOf(w, 'worker', w.owner, 'project');
    const ownersOnly = await sessionOf(w, 'worker', w.owner, 'private');
    const entries = {
      type: cronTrigger('side-type', 'agent: wide'),
      mode: cronTrigger('side-mode', 'agent: wide'),
      target: cronTrigger('side-target', 'agent: wide', 'target:', '  app: board', '  path: /hook', '  method: POST'),
      pin: cronTrigger('side-pin', 'session_mode: pinned', `session_id: ${shared}`),
    };
    const configWith = (e: typeof entries) => `${ROSTER}triggers:\n${Object.values(e).join('')}`;
    // The owner saves the triggers: a person's write saves a version.
    const saved = await call(w, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, { files: [{ path: 'kortix.yaml', content: configWith(entries) }], removes: [], base: fx.headOf(w), message: 'synthetic: triggers' });
    expect(saved.status).toBe(200);
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const changes: Array<[string, Partial<typeof entries>]> = [
      ['side-type', { type: '  - slug: side-type\n    type: change_request\n    prompt: synthetic\n    agent: wide\n' }],
      ['side-mode', { mode: cronTrigger('side-mode', 'agent: wide', 'session_mode: reuse') }],
      ['side-target', { target: cronTrigger('side-target', 'agent: wide') }],
      ['side-pin', { pin: cronTrigger('side-pin', 'session_mode: pinned', `session_id: ${ownersOnly}`) }],
    ];
    for (const [slug, change] of changes) {
      const crId = await holdConfig(w, writers.ownerId, { 'kortix.yaml': configWith({ ...entries, ...change }) });
      const refused = await call(person.bearer, 'POST', mergePath(w, crId), {});
      expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.update' } });
      expect(String(refused.body.message)).toContain(`changes trigger "${slug}"`);
      expect(await statusOf(crId)).toBe('open');
    }
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);

    // Only the prompt changes: the trigger starts what it started, and the person merges.
    const reworded = await holdConfig(w, writers.ownerId, { 'kortix.yaml': configWith({ ...entries, mode: entries.mode.replace('prompt: synthetic', 'prompt: synthetic, reworded') }) });
    expect((await call(person.bearer, 'POST', mergePath(w, reworded), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('prompt: synthetic, reworded');
  });
});
