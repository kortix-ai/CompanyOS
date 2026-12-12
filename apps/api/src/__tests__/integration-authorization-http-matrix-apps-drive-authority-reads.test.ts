import { afterAll, beforeAll, expect } from 'bun:test';
import { auditEvents, driveFolderAdminReads, projectSessions, roleAssignments, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import { ensurePersonalFolder, ensureProjectDrive, setFolderGrant } from '../drives/service';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { installFakePlatinum, platinum, removeFakePlatinum } from './helpers/config-import';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('drive-authority-reads', {
  'kortix.yaml': 'kortix_version: 3\nagents:\n  fixture-agent:\n    prompt: Only local authorization tests.\n',
});
beforeAll(() => {
  platinum.limits = { max_mounts_per_sandbox: 8 };
  installFakePlatinum();
});
afterAll(() => { removeFakePlatinum(); upstream.remove(); });

type Cell = AuthorizationMatrixCell;

async function contract(cell: Cell, operation: string) {
  // The matrix's generic sessions default to "default". Give every local
  // session the agent whose persisted folder grants this shard exercises.
  await db.update(projectSessions).set({ agentName: 'fixture-agent' }).where(eq(projectSessions.projectId, cell.projectId));
  // Members reach a shared folder only through an agent they may use. This
  // explicit object grant does not raise their workspace role.
  if (cell.role !== 'none') {
    await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      select ${cell.accountId}, 'user', ${cell.userId}, role_id, 'project', ${cell.projectId}::uuid, 'agent', 'fixture-agent', 'system'
      from kortix.roles where account_id is null and key = 'agent-user' and scope_type = 'project' on conflict do nothing`);
    invalidateIamCacheForUser(cell.userId);
  }
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  // Prepare the personal folder before the read: its lazy creation is not a read mutation.
  const folder = await ensurePersonalFolder(drive, cell.userId);
  const agentId = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
  const grantId = await setFolderGrant({ drive, path: '/Shared', principal: { type: 'agent', id: agentId }, level: 'read', grantedBy: cell.userId });
  await setFolderGrant({ drive, path: '/Writable', principal: { type: 'agent', id: agentId }, level: 'write', grantedBy: cell.userId });
  await db.insert(driveFolderAdminReads).values({ driveId: drive.driveId, folder, adminUserId: cell.userId,
    day: sql`(now() at time zone 'utc')::date`, firstAt: new Date('2026-01-01T01:00:00Z'), lastAt: new Date('2026-01-01T02:00:00Z'), opens: 3 }).onConflictDoNothing();
  const state = async () => ({
    grants: await db.select().from(roleAssignments).where(eq(roleAssignments.accountId, cell.accountId)).orderBy(roleAssignments.assignmentId),
    reads: await db.select().from(driveFolderAdminReads).where(eq(driveFolderAdminReads.driveId, drive.driveId)),
    audit: await db.select().from(auditEvents).where(and(eq(auditEvents.accountId, cell.accountId), eq(auditEvents.action, 'drive.folder.admin_access'))),
  });
  const before = await state();
  const writes = () => platinum.requests.filter(request => !request.startsWith('GET '));
  const beforeWrites = [...writes()];
  const options = { params: { driveId: drive.driveId, ...(operation === 'drives.agents.mounts.list' ? { agentName: 'fixture-agent' } : {}) },
    ...(operation === 'drives.admin_reads.list' ? { query: { path: `${folder}/nested.txt` } } : {}) };
  const allowed = cell.role !== 'none' && cell.caller !== 'service-account'
    && (operation !== 'drives.admin_reads.list' || cell.caller !== 'cron');
  const positive = async (response: Response) => {
    expect(response.status).toBe(200);
    const body = await response.json();
    if (operation === 'drives.mounts.list') expect(body).toEqual({ mounts: [], skipped: [], slots: 8 });
    if (operation === 'drives.agents.mounts.list') {
      expect(body).toEqual({ mounts: [
        { path: '/Shared', mountPath: '/drives/shared', readOnly: true, via: 'agent', grantId, level: 'read' },
        { path: '/Writable', mountPath: '/drives/writable', readOnly: false, via: 'agent', grantId: expect.any(String), level: 'write' },
      ], skipped: [], slots: 8 });
    }
    if (operation === 'drives.principals.list') {
      expect(body).toEqual({ people: [{ id: cell.userId, label: `${cell.userId}@example.test` }], teams: [],
        agents: [{ id: 'fixture-agent', label: 'fixture-agent' }] });
    }
    if (operation === 'drives.admin_reads.list') {
      expect(body).toEqual({ folder, reads: [{ adminUserId: cell.userId, label: `${cell.userId}@example.test`,
        day: before.reads[0]?.day, firstAt: '2026-01-01T01:00:00.000Z', lastAt: '2026-01-01T02:00:00.000Z', opens: 3 }] });
    }
  };
  const anonymous = await cell.request(operation, { ...options, credential: '' });
  expect(anonymous.status).toBe(401);
  expect(await anonymous.json()).toMatchObject({ message: 'Missing authentication token' });
  const response = await cell.request(operation, options);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await state()).toEqual(before);
    expect(writes()).toEqual(beforeWrites);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 404') } });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts })
        .from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
      // Held previews redact nested payloads. The same seeded resource has an unredacted positive control.
      if (cell.decision === 'approve' && allowed) await positive(await cell.request(operation, { ...options, credential: cell.person }));
    }
  } else if (allowed) {
    await positive(response);
  } else {
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ message: cell.caller === 'service-account' ? 'principal_id is not a known user'
      : cell.role === 'none' ? 'Files not found' : 'File or folder not found' });
  }
  // Boundary values go through the registry adapter, not a direct handler call.
  if (cell.caller === 'person' && cell.role === 'owner' && cell.policy === 'allow') {
    expect((await cell.request(operation, { ...options, params: { ...options.params, driveId: crypto.randomUUID() } })).status).toBe(404);
    if (operation === 'drives.agents.mounts.list') {
      const unknown = await cell.request(operation, { params: { driveId: drive.driveId, agentName: 'unknown-agent' } });
      expect(unknown.status).toBe(200);
      expect(await unknown.json()).toEqual({ mounts: [], skipped: [], slots: 8 });
    }
    if (operation === 'drives.admin_reads.list') {
      const ordinary = await cell.request(operation, { ...options, query: { path: '/Shared' } });
      expect(ordinary.status).toBe(200);
      expect(await ordinary.json()).toEqual({ folder: null, reads: [] });
    }
  }
  expect(await state()).toEqual(before);
  expect(writes()).toEqual(beforeWrites);
}

registerAuthorizationMatrix('apps-drive-authority-reads', {
  'drives.mounts.list': async cell => contract(cell, 'drives.mounts.list'),
  'drives.agents.mounts.list': async cell => contract(cell, 'drives.agents.mounts.list'),
  'drives.principals.list': async cell => contract(cell, 'drives.principals.list'),
  'drives.admin_reads.list': async cell => contract(cell, 'drives.admin_reads.list'),
}, { repoUrl: upstream.repoUrl, metadata: { experimental: { shared_drives: true, path_access: false, kortix_bot: false } } });
