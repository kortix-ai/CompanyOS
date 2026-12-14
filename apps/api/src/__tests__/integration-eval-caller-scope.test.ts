/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * an eval job runs only agents its caller may run, and an eval route reads
 * only tasks its caller may read (Drive-style Access Plan A8.3, findings 3
 * and 7 of the security review).
 *
 * - A trial is a session of its agent, with that agent's connectors and
 *   secrets. RUNNER may run `reader` and not `drafter`: a job, a dry run, a
 *   rerun and a retry that name `drafter` answer 403 `agent_not_accessible`
 *   and queue nothing. `oracle` and `nop` run a task's own script in an
 *   agent's sandbox, so the job stores one RUNNER may run, and is refused
 *   where there is none.
 * - A workspace that started closed (`path_access`): the suites, a task, its
 *   files and its results stay hidden until the task's folder is shared, and
 *   no job runs it.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { loadProjectRow } = await import('../projects/surface');
const { seedPathAccess } = await import('../projects/path-access-seed');
const { eq, sql } = await import('drizzle-orm');
const { evalJobs, evalTrials, projects } = await import('@kortix/db');
const { EvalJobConfigSchema } = await import('@kortix/api-contract');
const { config } = await import('../config');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-eval-scope-');
const { fx, workspaceAt } = world;
// Only the Files availability test reads the key: every volume request is faked.
const previousKey = config.PLATINUM_API_KEY;

beforeAll(async () => {
  config.PLATINUM_API_KEY = 'synthetic-inert-unusable';
  await world.setup('integration-eval-caller-scope');
});
afterAll(async () => {
  config.PLATINUM_API_KEY = previousKey;
  await world.teardown();
});

const TASK = 'evals/tasks/answer';
const FILES: Record<string, string> = {
  'kortix.yaml': [
    'default_agent: drafter',
    'agents:',
    ...['drafter', 'reader'].flatMap((name) => agentFile(name, LISTS[name]!, `Synthetic ${name}.`).split('\n').slice(1).filter(Boolean)),
    'evals:',
    '  smoke:',
    '    tasks:',
    `      - path: ${TASK}`,
    '    agents:',
    '      - name: reader',
    '',
  ].join('\n'),
  [`${TASK}/task.toml`]: 'version = "1.0"\n',
  [`${TASK}/instruction.md`]: 'A synthetic instruction.\n',
  [`${TASK}/tests/test.sh`]: '#!/bin/sh\necho 1\n',
  [`${TASK}/README.md`]: '# Synthetic task\n',
};
const ROLE = ['project.read', 'project.file.read', 'project.agent.read', 'project.session.start', 'project.session.read'];

const base = (w: Workspace) => `/v1/projects/${w.projectId}/evals`;
const get = (as: Workspace, path: string) => call(as, 'GET', `${base(as)}${path}`);
const post = (as: Workspace, path: string, body: Record<string, unknown> = {}) => call(as, 'POST', `${base(as)}${path}`, body);
const jobsOf = async (w: Workspace) => (await db.select().from(evalJobs).where(eq(evalJobs.projectId, w.projectId))).length;
/** A job config that runs the task with `agents`. */
const jobWith = (...agents: string[]) => ({ config: { tasks: [{ path: TASK }], agents: agents.map((name) => ({ name })) } });

/** `w` with evals on and a person who may run the agents `may`. */
async function withRunner(w: Workspace, may: string[] = ['reader']) {
  await db
    .update(projects)
    .set({ metadata: sql`jsonb_set(${projects.metadata}, '{experimental}', coalesce(${projects.metadata} -> 'experimental', '{}'::jsonb) || '{"evals": true}'::jsonb)` })
    .where(eq(projects.projectId, w.projectId));
  const runner = await personWithId(w, { actions: ROLE }, 'runner');
  for (const agent of may) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: agent, principalType: 'member', principalId: runner.userId, grantedBy: w.owner });
  }
  clearAuthorizeCaches();
  return { w, runner, as: fx.as(w, runner.bearer) };
}

/** An ended job of `w` with one ended trial of `agent`. */
async function endedJob(w: Workspace, agent: string, startedBy: Record<string, unknown> = {}) {
  const [job] = await db
    .insert(evalJobs)
    .values({ projectId: w.projectId, accountId: w.accountId, jobName: `synthetic-${crypto.randomUUID().slice(0, 8)}`, commitSha: fx.headOf(w), config: EvalJobConfigSchema.parse({}), folder: '/Evals/synthetic', status: 'completed', createdBy: w.owner, startedBy })
    .returning({ jobId: evalJobs.jobId });
  const [trial] = await db
    .insert(evalTrials)
    .values({ jobId: job!.jobId, projectId: w.projectId, trialName: 'synthetic-trial', taskName: 'answer', taskRef: { kind: 'repo', path: TASK }, agent, attempt: 1, status: 'completed' })
    .returning({ trialId: evalTrials.trialId });
  return { job: job!.jobId, trial: trial!.trialId };
}

describe('a job runs only agents its caller may run', () => {
  test('create and dry run: 403 for an agent they may not run, and nothing is queued; one they may run starts', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    for (const [body, agent] of [[jobWith('drafter'), 'drafter'], [jobWith('reader', 'drafter'), 'drafter'], [jobWith('default'), 'drafter']] as const) {
      for (const extra of [{}, { dry_run: true }]) {
        const r = await post(as, '/jobs', { ...body, ...extra });
        expect([agent, r.status, r.body.code]).toEqual([agent, 403, 'agent_not_accessible']);
        expect(String(r.body.error)).toContain(agent);
      }
    }
    expect(await jobsOf(w)).toBe(0);
    expect((await post(as, '/jobs', { suite: 'smoke' })).status).toBe(201);
    expect((await post(w, '/jobs', jobWith('drafter'))).status).toBe(201);
    expect(await jobsOf(w)).toBe(2);
  });

  test("oracle and nop run in the sandbox of an agent the caller may run: the job keeps it; none, 403", async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    const started = await post(as, '/jobs', jobWith('oracle', 'nop'));
    expect(started.status).toBe(201);
    const stored = async (id: unknown) => ((await db.select({ startedBy: evalJobs.startedBy }).from(evalJobs).where(eq(evalJobs.jobId, String(id))))[0]!.startedBy as { sandbox_agent?: string }).sandbox_agent;
    expect(await stored((started.body.job as { job_id: string }).job_id)).toBe('reader');
    const byOwner = await post(w, '/jobs', jobWith('oracle'));
    expect(await stored((byOwner.body.job as { job_id: string }).job_id)).toBe('drafter');

    const none = await withRunner(await workspaceAt('off', FILES), []);
    const refused = await post(none.as, '/jobs', jobWith('oracle'));
    expect([refused.status, refused.body.code]).toEqual([403, 'agent_not_accessible']);
    expect(await jobsOf(none.w)).toBe(0);
  });

  test('rerun and retry: 403 for a trial of an agent they may not run, and for oracle in the sandbox of one', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    const closed = await endedJob(w, 'drafter');
    const oracle = await endedJob(w, 'oracle', { principal_type: 'human', sandbox_agent: 'drafter' });
    const open = await endedJob(w, 'reader');
    for (const path of [`/jobs/${closed.job}/rerun`, `/jobs/${closed.job}/trials/${closed.trial}/retry`, `/jobs/${oracle.job}/trials/${oracle.trial}/retry`]) {
      const r = await post(as, path);
      expect([path, r.status, r.body.code]).toEqual([path, 403, 'agent_not_accessible']);
    }
    expect(await jobsOf(w)).toBe(3);
    expect((await db.select().from(evalTrials).where(eq(evalTrials.projectId, w.projectId))).length).toBe(3);
    expect((await post(as, `/jobs/${open.job}/rerun`)).status).toBe(201);
    expect((await post(as, `/jobs/${open.job}/trials/${open.trial}/retry`)).status).toBe(201);
    expect((await post(w, `/jobs/${closed.job}/rerun`)).status).toBe(201);
  });
});

describe('a workspace that started closed: an eval route reads what is shared', () => {
  test('the suites, the task, its files and its results stay hidden, and no job runs it, until its folder is shared', async () => {
    const closed = await workspaceAt('unseeded', FILES);
    await seedPathAccess((await loadProjectRow(closed.projectId))!, { general: 'none' });
    const { w, runner, as } = await withRunner(closed);
    const listed = async (who: Workspace) => {
      const r = await get(who, `/tasks?path=${encodeURIComponent(TASK)}`);
      expect(r.status).toBe(200);
      return r.body.tasks as Array<{ task_id: string }>;
    };
    const suites = async (who: Workspace) => ((await get(who, '')).body.suites as Array<{ name: string }>).map((suite) => suite.name);
    const id = (await listed(w))[0]!.task_id;
    const statuses = async () => [
      (await get(as, `/tasks/${id}`)).status,
      (await get(as, `/tasks/${id}/file?path=instruction.md`)).status,
      (await get(as, `/tasks/${id}/results`)).status,
    ];
    const done = await endedJob(w, 'reader');
    const instruction = async () => (await get(as, `/jobs/${done.job}/trials/${done.trial}`)).body.instruction;

    expect(await listed(as)).toEqual([]);
    expect(await statuses()).toEqual([404, 404, 404]);
    expect(await suites(as)).toEqual([]);
    expect(await suites(w)).toEqual(['smoke']);
    expect(await instruction()).toBeNull();
    for (const [path, body] of [['/jobs', { suite: 'smoke' }], ['/jobs', jobWith('reader')], [`/jobs/${done.job}/rerun`, {}], [`/jobs/${done.job}/trials/${done.trial}/retry`, {}]] as const) {
      const r = await post(as, path, body);
      expect([path, r.status, r.body.error]).toEqual([path, 403, 'eval_forbidden']);
    }
    expect(await jobsOf(w)).toBe(1);

    await storeGrant(w, 'config', '/Config/evals', { type: 'user', id: runner.userId }, 'read');
    expect((await listed(as)).length).toBe(1);
    expect(await statuses()).toEqual([200, 200, 200]);
    expect(await instruction()).toBe('A synthetic instruction.');
    expect(await suites(as)).toEqual([]);
    expect((await post(as, '/jobs', jobWith('reader'))).status).toBe(201);
    await storeGrant(w, 'config', '/Config', { type: 'user', id: runner.userId }, 'read');
    expect(await suites(as)).toEqual(['smoke']);
  });
});
