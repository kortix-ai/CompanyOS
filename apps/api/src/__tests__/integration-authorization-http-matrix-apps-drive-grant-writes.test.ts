import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { iamRoles, roleAssignments, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensureProjectDrive, setFolderGrant } from '../drives/service';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { installFakePlatinum, platinum, removeFakePlatinum } from './helpers/config-import';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Persist approval settlement and its resume command, but never deliver it to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

beforeAll(installFakePlatinum);
afterAll(removeFakePlatinum);

const operations = ['drives.access.set', 'drives.access.delete'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  // Only this disposable project's leases change. Provisioning authenticates a
  // session token, but cannot select a live or previously mounted sandbox.
  // Reinsert the synthetic lease: updating active -> provisioning stamps
  // stretchParkedAt, which the trigger deliberately prevents updates from clearing.
  await db.transaction(async tx => {
    const rows = await tx.delete(sessionSandboxes)
      .where(and(eq(sessionSandboxes.accountId, cell.accountId), eq(sessionSandboxes.projectId, cell.projectId))).returning();
    if (rows.length) await tx.insert(sessionSandboxes).values(rows.map((row): typeof sessionSandboxes.$inferInsert => ({ ...row, status: 'provisioning', externalId: null, metadata: {} })));
  });
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  const principalId = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'grant-recipient' });
  const controlId = await setFolderGrant({ drive, path: '/Control', principal: { type: 'agent', id: principalId }, level: 'read', grantedBy: cell.userId });
  const grantId = operation === 'drives.access.delete'
    ? await setFolderGrant({ drive, path: '/Team', principal: { type: 'agent', id: principalId }, level: 'write', grantedBy: cell.userId })
    : null;
  const read = () => db.select({ grantId: roleAssignments.assignmentId, path: roleAssignments.objectId, principalId: roleAssignments.principalId, principalType: roleAssignments.principalType, role: iamRoles.key, source: roleAssignments.source, grantedBy: roleAssignments.grantedBy })
    .from(roleAssignments).innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.scopeId, cell.projectId), eq(roleAssignments.objectType, 'folder'), inArray(roleAssignments.objectId, ['/Team', '/Control'])))
    .orderBy(roleAssignments.objectId);
  const before = await read();
  expect(before).toHaveLength(grantId ? 2 : 1);
  const leases = () => db.select({ status: sessionSandboxes.status, externalId: sessionSandboxes.externalId, metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes).where(eq(sessionSandboxes.projectId, cell.projectId));
  const beforeLeases = await leases();
  expect(beforeLeases).toEqual(Array.from({ length: cell.caller === 'child' ? 2 : cell.sessionCaller ? 1 : 0 }, () => ({ status: 'provisioning', externalId: null, metadata: {} })));
  const candidates = () => db.select({ id: sessionSandboxes.sandboxId }).from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.projectId, cell.projectId), sql`(${sessionSandboxes.status} = 'active' or jsonb_array_length(coalesce(${sessionSandboxes.metadata} -> 'driveMounts', '[]'::jsonb)) > 0)`));
  expect(await candidates()).toEqual([]);
  const providerCalls = platinum.requests.length;
  const unchanged = async () => {
    expect(await read()).toEqual(before);
    expect(await leases()).toEqual(beforeLeases);
    expect(await candidates()).toEqual([]);
    expect(platinum.requests.slice(providerCalls)).toEqual([]);
  };
  const response = await cell.request(operation, {
    params: { driveId: drive.driveId, ...(grantId ? { grantId } : {}) },
    ...(operation === 'drives.access.set' ? { body: { path: '/Team', principalType: 'agent', principalId: 'grant-recipient', level: 'write' } } : {}),
  });
  // Configuring another agent is a separate ceiling, before ask policy. My
  // Kortix uses its person's folder authority; standalone service accounts do not.
  const boundary = cell.sessionCaller && cell.caller !== 'my-kortix';
  const allowed = (cell.caller === 'person' || cell.caller === 'my-kortix') && (cell.role === 'owner' || cell.role === 'manager');
  const refusal = 404;
  const success = operation === 'drives.access.set' ? 200 : 204;
  let changed = false;
  let returnedGrantId: string | undefined;
  let heldPreview: unknown;
  if (cell.sessionCaller && (cell.policy === 'deny' || boundary)) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: cell.policy === 'deny' ? 'policy_block' : 'agent_boundary', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    await unchanged();
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    await unchanged();
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      changed = cell.decision === 'approve' && allowed;
      const result = await cell.held(id);
      expect(result).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : changed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${refusal}`) } });
      if (changed) {
        heldPreview = result?.outcome?.output_preview;
        if (operation === 'drives.access.delete') expect(heldPreview).toBe('{"status":204,"data":null}');
      }
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, source: sessionLifecycleCommands.source, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, source: 'system:approval-resume', status: 'queued', attempts: 0 }] : []);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? success : refusal);
    if (allowed) {
      changed = true;
      if (operation === 'drives.access.set') {
        const body = await response.json();
        expect(body).toEqual({ grantId: expect.any(String) });
        if (typeof body.grantId !== 'string') throw new Error('Share response has no grantId');
        returnedGrantId = body.grantId;
      } else expect(await response.text()).toBe('');
    } else expect((await response.json()).message).toEqual(expect.any(String));
  }
  if (!changed) await unchanged();
  else {
    const after = await read();
    expect(after.filter(row => row.path === '/Control')).toEqual(before.filter(row => row.grantId === controlId));
    if (operation === 'drives.access.set') {
      const expected = { grantId: expect.any(String), path: '/Team', principalId, principalType: 'service_account', role: 'folder-writer', source: 'manual', grantedBy: cell.userId };
      expect(after.filter(row => row.path === '/Team')).toEqual([expected]);
      const storedId = after.find(row => row.path === '/Team')?.grantId;
      if (returnedGrantId !== undefined) expect(storedId).toBe(returnedGrantId);
      else {
        expect(typeof heldPreview).toBe('string');
        if (typeof heldPreview !== 'string') throw new Error('Approved share has no output preview');
        expect(JSON.parse(heldPreview)).toEqual({ status: 200, data: { grantId: storedId } });
      }
    } else expect(after.filter(row => row.path === '/Team')).toEqual([]);
    expect(await leases()).toEqual(beforeLeases);
    expect(await candidates()).toEqual([]);
    expect(platinum.requests.slice(providerCalls)).toEqual([]);
  }
}]));

registerAuthorizationMatrix('apps-drive-grant-writes', contracts, { metadata: { experimental: { shared_drives: true } } });
