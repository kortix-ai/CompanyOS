import { afterAll, expect, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeRequests, connectorProjectPolicies, serviceAccounts } from '@kortix/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { and, eq, sql } from 'drizzle-orm';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import * as delivery from '../projects/surface';
import * as archiveStore from '../config-releases/store';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import { db } from '../shared/db';
import { operationById } from '../shared/operation-registry';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

type Cell = Parameters<Parameters<typeof registerAuthorizationMatrix>[1][string]>[0];
type Input = NonNullable<Parameters<Cell['request']>[1]>;

// The merge-by-number HTTP fixture's real branch ancestry: no remote provider,
// no invalid paths, and no unrelated-history merge failures.
const raw = 'kortix_version: 3\nagents:\n  helper:\n    prompt: Help.\n';
const upstream = createLocalGitUpstream('authorization-git', { 'kortix.yaml': raw });
const base = upstream.tip();
const work = mkdtempSync(join(tmpdir(), 'kortix-authorization-git-'));
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work, stdio: 'pipe' }).toString().trim();
git('clone', '-q', '--branch', 'main', upstream.repoUrl, '.');
writeFileSync(join(work, 'feature.txt'), 'matrix feature\n');
git('add', '.');
git('commit', '-q', '-m', 'matrix feature');
git('push', '-q', 'origin', 'HEAD:refs/heads/matrix-feature');
const head = git('rev-parse', 'HEAD');
// A merge publishes a derived archive in the background. Keep that provider
// inert too; the route, Git merge and persisted change request remain real.
const archives = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());
// Keep the durable resume row, but never start a cloud daemon from this local suite.
const resume = spyOn(delivery, 'drainSessionLifecycleQueue').mockResolvedValue({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 });
afterAll(() => { archives.mockRestore(); resume.mockRestore(); upstream.remove(); rmSync(work, { recursive: true, force: true }); });

const sessionCaller = (cell: Cell) => cell.caller !== 'person' && cell.caller !== 'service-account';
const governed = (cell: Cell) => ['named-agent', 'child', 'cron'].includes(cell.caller);
const reader = (cell: Cell) => cell.caller === 'service-account' || cell.role !== 'none';
const writer = (cell: Cell) => cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager');
// replica-local: one test process seeds each synthetic workspace once.
const prepared = new Set<string>();

async function repository(cell: Cell) {
  if (prepared.has(cell.projectId)) return;
  prepared.add(cell.projectId);
  await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: upstream.repoUrl, defaultBranch: 'main' });
  if (governed(cell)) {
    const [agent] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!agent) throw new Error('No governed identity');
    // These are assigned agent roles, not inherited launcher roles. The two
    // role groups deliberately exercise a read-only member and a manager.
    const role = writer(cell) ? 'manager' : 'member';
    const assigned = await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${agent.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = ${role} and scope_type = 'project' returning assignment_id`);
    expect(assigned).toHaveLength(1);
    invalidateIamCacheForUser(agent.id);
  }
}

/** Policy is independent of route IAM: a held call still has to pass IAM when run. */
async function check(cell: Cell, id: string, input: Input, allowed: boolean, positive: (body: unknown) => void | Promise<void>, unchanged: () => Promise<void> = async () => {}) {
  const operation = operationById(id);
  expect(operation?.operation.exposure, id).toBe('agent');
  // A preceding merge reconciles rules from kortix.yaml. Restore this cell's
  // declared rule before each independent operation, not the preceding result.
  await db.delete(connectorProjectPolicies).where(and(eq(connectorProjectPolicies.projectId, cell.projectId), eq(connectorProjectPolicies.match, `kortix.${id}`)));
  if (cell.policy !== 'allow') await db.insert(connectorProjectPolicies).values({ projectId: cell.projectId, match: `kortix.${id}`, action: cell.policy === 'deny' ? 'block' : 'require_approval', position: 0 });
  const response = await cell.request(id, input);
  if (sessionCaller(cell) && cell.policy === 'deny') {
    expect(response.status, id).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation: id });
    await unchanged();
    return;
  }
  if (sessionCaller(cell) && cell.policy.startsWith('ask')) {
    const execution = await cell.approvalId(response, id);
    expect(await cell.held(execution)).toMatchObject({ state: 'held' });
    await unchanged();
    const resolution = await cell.resolve(execution, cell.decision);
    expect(resolution.status, id).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') { await unchanged(); return; }
    await cell.runHeldCall(execution);
    const final = await cell.held(execution);
    if (cell.decision === 'deny') {
      expect(final).toMatchObject({ state: 'cancelled' });
      await unchanged();
    } else if (!allowed) {
      expect(final).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      await unchanged();
    } else {
      expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
      if (typeof final?.outcome?.output_preview !== 'string') throw new Error(`No result for ${id}`);
      const output: unknown = JSON.parse(final.outcome.output_preview);
      expect(output).toMatchObject({ status: id === 'change_requests.create' ? 201 : 200 });
      if (!output || typeof output !== 'object' || !('data' in output)) throw new Error(`No route data for ${id}`);
      // The persisted preview redacts nested arrays and objects. Check its
      // scalar result, then read the same resource through the person's route.
      if (operation?.method === 'GET' || id === 'manifest.validate') {
        const readback = await cell.request(id, { ...input, credential: cell.person });
        expect(readback.status, id).toBe(200);
        const body: unknown = await readback.json();
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          const scalars = Object.fromEntries(Object.entries(body).filter(([, value]) => value === null || typeof value !== 'object'));
          expect(output.data).toMatchObject(scalars);
        }
        await positive(body);
      } else {
        await positive(output.data);
      }
    }
    return;
  }
  expect(response.status, `${id}: ${await response.clone().text()}`).toBe(allowed ? (id === 'change_requests.create' ? 201 : 200) : 403);
  const body: unknown = await response.json();
  if (allowed) await positive(body);
  else {
    expect(body).toMatchObject({ error: expect.anything() });
    await unchanged();
  }
}

async function cr(cell: Cell, status: 'open' | 'closed' = 'open') {
  await repository(cell);
  await db.delete(changeRequests).where(eq(changeRequests.projectId, cell.projectId));
  const creator = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
    : cell.userId;
  if (!creator) throw new Error('No fixture creator');
  const [row] = await db.insert(changeRequests).values({ accountId: cell.accountId, projectId: cell.projectId, number: 233,
    title: 'Matrix change', baseRef: 'main', headRef: 'matrix-feature', status, createdBy: creator,
    headCommitSha: head, baseCommitSha: base,
  }).returning();
  if (!row) throw new Error('No seeded change request');
  return row;
}

const readCases: Record<string, (cell: Cell) => Promise<void>> = {
  'branches.list': async cell => {
    await repository(cell);
    await check(cell, 'branches.list', {}, reader(cell), body => {
      expect(body).toMatchObject({ default_branch: 'main', branches: expect.arrayContaining([expect.objectContaining({ name: 'main' }), expect.objectContaining({ name: 'matrix-feature' })]) });
    });
  },
  'commits.list': async cell => {
    await repository(cell);
    await check(cell, 'commits.list', { query: { ref: 'matrix-feature', limit: '1' } }, reader(cell), body => {
      expect(body).toMatchObject({ ref: 'matrix-feature', commits: [expect.objectContaining({ hash: head, subject: 'matrix feature' })], hasMore: true });
    });
  },
  'commits.get': async cell => {
    await repository(cell);
    await check(cell, 'commits.get', { params: { sha: head } }, reader(cell), body => {
      expect(body).toMatchObject({ hash: head, parents: [base], files: [expect.objectContaining({ path: 'feature.txt', status: 'added' })] });
    });
  },
  'commits.diff.get': async cell => {
    await repository(cell);
    await check(cell, 'commits.diff.get', { params: { sha: head } }, reader(cell), body => {
      expect(body).toMatchObject({ patch: expect.stringContaining('+matrix feature') });
    });
  },
  'version_diff.get': async cell => {
    await repository(cell);
    await check(cell, 'version_diff.get', { query: { from: 'matrix-feature', into: 'main' } }, reader(cell), body => {
      expect(body).toMatchObject({ from_sha: head, into_sha: base, files_changed: 1, additions: 1, deletions: 0, is_up_to_date: false });
    });
  },
  'manifest.validate': async cell => {
    await repository(cell);
    await check(cell, 'manifest.validate', { body: { raw } }, reader(cell), body => { expect(body).toMatchObject({ valid: true }); });
  },
  'change_requests.list': async cell => {
    const row = await cr(cell);
    await check(cell, 'change_requests.list', {}, reader(cell), body => {
      expect(body).toMatchObject({ change_requests: [expect.objectContaining({ cr_id: row.crId, number: 233, title: 'Matrix change' })], next_cursor: null });
    });
  },
  'change_requests.get': async cell => {
    const row = await cr(cell);
    await check(cell, 'change_requests.get', { params: { crId: '233' } }, reader(cell), body => {
      expect(body).toMatchObject({ change_request: { cr_id: row.crId, status: 'open', head_commit_sha: head, base_commit_sha: base } });
    });
  },
  'change_requests.diff.get': async cell => {
    const row = await cr(cell);
    await check(cell, 'change_requests.diff.get', { params: { crId: '233' } }, reader(cell), body => {
      expect(body).toMatchObject({ cr_id: row.crId, head_sha: head, base_sha: base, files_changed: 1, additions: 1, patch: expect.stringContaining('+matrix feature') });
    });
  },
  'change_requests.merge_preview.get': async cell => {
    await cr(cell);
    await check(cell, 'change_requests.merge_preview.get', { params: { crId: '233' } }, reader(cell), body => {
      expect(body).toMatchObject({ head_sha: head, base_sha: base, can_merge: true, can_fast_forward: true, conflicts: [] });
    });
  },
};

const writeCases: Record<string, (cell: Cell) => Promise<void>> = {};
for (const id of ['change_requests.update', 'change_requests.close', 'change_requests.reopen', 'change_requests.request_changes']) {
  writeCases[id] = async cell => {
    const before = await cr(cell, id === 'change_requests.reopen' ? 'closed' : 'open');
    const stored = async () => (await db.select().from(changeRequests).where(eq(changeRequests.crId, before.crId)))[0];
    const unchanged = async () => { expect(await stored()).toEqual(before); };
    await check(cell, id, { params: { crId: '233' }, ...(id === 'change_requests.update' ? { body: { title: 'Matrix updated' } } : id === 'change_requests.request_changes' ? { body: { feedback: 'Matrix feedback' } } : {}) }, writer(cell), async body => {
      const row = await stored();
      expect(row?.crId).toBe(before.crId);
      if (id === 'change_requests.update') { expect(body).toMatchObject({ title: 'Matrix updated' }); expect(row?.title).toBe('Matrix updated'); }
      if (id === 'change_requests.close') { expect(body).toMatchObject({ status: 'closed' }); expect(row?.status).toBe('closed'); expect(row?.closedBy).toBe(cell.userId); }
      if (id === 'change_requests.reopen') { expect(body).toMatchObject({ status: 'open' }); expect(row?.status).toBe('open'); }
      if (id === 'change_requests.request_changes') {
        expect(body).toMatchObject({ delivering: false });
        expect(row?.metadata).toMatchObject({ requested_changes: [expect.objectContaining({ text: 'Matrix feedback', by: cell.userId })] });
      }
    }, unchanged);
  };
}

writeCases['change_requests.create'] = async cell => {
  await repository(cell);
  await db.delete(changeRequests).where(eq(changeRequests.projectId, cell.projectId));
  const stored = () => db.select().from(changeRequests).where(eq(changeRequests.projectId, cell.projectId));
  await check(cell, 'change_requests.create', { body: { title: 'Matrix created', head_ref: 'matrix-feature', base_ref: 'main' } }, writer(cell), async body => {
    expect(body).toMatchObject({ title: 'Matrix created', status: 'open', head_commit_sha: head, base_commit_sha: base });
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'Matrix created', status: 'open', headRef: 'matrix-feature', baseRef: 'main', originSessionId: cell.sessionId });
  }, async () => { expect(await stored()).toEqual([]); });
};

// A real merge changes its upstream, so each cell gets its own target branch.
writeCases['change_requests.merge'] = async cell => {
  const row = await cr(cell);
  const target = `matrix-merge-${cell.caller}-${cell.role}-${cell.policy}`;
  git('push', '-q', 'origin', `${base}:refs/heads/${target}`);
  await db.update(changeRequests).set({ baseRef: target }).where(eq(changeRequests.crId, row.crId));
  const stored = async () => (await db.select().from(changeRequests).where(eq(changeRequests.crId, row.crId)))[0];
  const tip = () => git('ls-remote', upstream.repoUrl, `refs/heads/${target}`).split(/\s/)[0];
  const unchanged = async () => { expect((await stored())?.status).toBe('open'); expect(tip()).toBe(base); };
  await check(cell, 'change_requests.merge', { params: { crId: '233' } }, writer(cell), async body => {
    expect(body).toMatchObject({ change_request: expect.anything() });
    const merged = await stored();
    expect(merged).toMatchObject({ status: 'merged', mergedBy: cell.userId, headCommitSha: head, baseCommitSha: base });
    expect(merged?.mergeCommitSha).toBeTruthy();
    expect(merged?.mergeCommitSha).toBe(tip());
  }, unchanged);
};

writeCases['change_requests.revert'] = async cell => {
  const row = await cr(cell);
  const target = `matrix-revert-${cell.caller}-${cell.role}-${cell.policy}`;
  git('push', '-q', 'origin', `${head}:refs/heads/${target}`);
  // eslint-disable-next-line kortix-api/guarded-status -- Seed a synthetic already-merged change, not a product transition.
  await db.update(changeRequests).set({ baseRef: target, status: 'merged', mergeCommitSha: head, mergedBy: cell.userId, mergedAt: new Date() }).where(eq(changeRequests.crId, row.crId));
  const stored = async () => (await db.select().from(changeRequests).where(eq(changeRequests.crId, row.crId)))[0];
  const unchanged = async () => { expect((await stored())?.revertCommitSha).toBeNull(); expect(git('ls-remote', upstream.repoUrl, `refs/heads/${target}`).split(/\s/)[0]).toBe(head); };
  await check(cell, 'change_requests.revert', { params: { crId: '233' } }, writer(cell), async body => {
    expect(body).toMatchObject({ change_request: expect.anything(), revert: expect.anything() });
    const reverted = await stored();
    expect(reverted?.revertCommitSha).toBeTruthy();
    expect(reverted?.revertedBy).toBe(cell.userId);
    expect(reverted?.revertCommitSha).toBe(git('ls-remote', upstream.repoUrl, `refs/heads/${target}`).split(/\s/)[0]);
    git('fetch', '-q', 'origin', target);
    expect(git('ls-tree', '--name-only', 'FETCH_HEAD')).not.toContain('feature.txt');
  }, unchanged);
};

writeCases['git.connection.get'] = async cell => {
  await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: '' });
  await check(cell, 'git.connection.get', {}, reader(cell), body => { expect(body).toMatchObject({ state: 'not_connected' }); });
  if (['named-agent', 'my-kortix'].includes(cell.caller) && cell.role === 'manager' && cell.policy === 'ask-approve') {
    await db.delete(connectorProjectPolicies).where(and(eq(connectorProjectPolicies.projectId, cell.projectId), eq(connectorProjectPolicies.match, 'kortix.change_requests.update')));
    await db.insert(connectorProjectPolicies).values({ projectId: cell.projectId, match: 'kortix.change_requests.update', action: 'require_approval', position: 0 });
  }
  if (cell.caller === 'named-agent' && cell.role === 'manager' && cell.policy === 'ask-approve') {
    const before = await cr(cell);
    const execution = await cell.approvalId(await cell.request('change_requests.update', { params: { crId: '233' }, body: { title: 'Must not land after demotion' } }), 'change_requests.update');
    expect((await cell.resolve(execution, 'approve')).status).toBe(200);
    const [agent] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!agent) throw new Error('No governed identity');
    await db.execute(sql`update kortix.role_assignments set role_id = (select role_id from kortix.roles where account_id is null and key = 'member' and scope_type = 'project')
      where account_id = ${cell.accountId} and principal_type = 'service_account' and principal_id = ${agent.id} and scope_type = 'project' and scope_id = ${cell.projectId}::uuid`);
    invalidateIamCacheForUser(agent.id);
    await cell.runHeldCall(execution);
    expect(await cell.held(execution)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
    expect((await db.select().from(changeRequests).where(eq(changeRequests.crId, before.crId)))[0]).toEqual(before);
  }
  if (cell.caller === 'my-kortix' && cell.role === 'manager' && cell.policy === 'ask-approve') {
    // Approval is not a permanent person grant: offboarding between the
    // decision and dispatch must stop the approved call.
    const before = await cr(cell);
    const execution = await cell.approvalId(await cell.request('change_requests.update', { params: { crId: '233' }, body: { title: 'Must not land after offboarding' } }), 'change_requests.update');
    expect((await cell.resolve(execution, 'approve')).status).toBe(200);
    await cell.revoke();
    invalidateIamCacheForUser(cell.userId);
    await cell.runHeldCall(execution);
    expect(await cell.held(execution)).toMatchObject({ state: 'refused', outcome: { status: 'refused', reason: 'caller_revoked' } });
    expect((await db.select().from(changeRequests).where(eq(changeRequests.crId, before.crId)))[0]).toEqual(before);
  }
};

registerAuthorizationMatrix('git-read-and-lifecycle', { ...readCases, ...writeCases }, { repoUrl: upstream.repoUrl });
