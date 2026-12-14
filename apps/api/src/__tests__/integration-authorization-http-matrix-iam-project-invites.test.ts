import { expect } from 'bun:test';
import { accountInvitations, roleAssignments } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { pendingPrincipalId } from '../iam/actor';
import { assignPendingProjectRole } from '../iam/assignments';
import { deleteProjectRows, projectsView } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertIamOperation, inherited, projectManager } from './helpers/authorization-http-matrix-iam';
import { seedProject } from './helpers/integration-fixtures';

const operations = ['access.invites.list', 'access.invites.delete'] as const;
registerAuthorizationMatrix('iam-project-invites', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const inviteId = crypto.randomUUID();
  const email = `${inviteId}@example.test`;
  const list = operation === 'access.invites.list';
  const grants = [{ project_id: cell.projectId, role: 'member' as const }];
  await db.insert(accountInvitations).values({ inviteId, accountId: cell.accountId, email, initialRole: 'member', createdForProjectId: cell.projectId, bootstrapGrants: grants,
    expiresAt: new Date('2099-01-01T00:00:00.000Z') });
  const sibling = !list && projectManager(cell) && (cell.role === 'owner' || cell.role === 'manager')
    ? await seedProject('invite-sibling', { accountId: cell.accountId }) : null;
  const pending = () => db.select({ id: roleAssignments.assignmentId, project: roleAssignments.scopeId,
    role: roleAssignments.roleId, expires: roleAssignments.expiresAt, source: roleAssignments.source })
    .from(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId),
      eq(roleAssignments.principalType, 'pending'), eq(roleAssignments.principalId, pendingPrincipalId(email))))
    .orderBy(roleAssignments.assignmentId);
  try {
    if (!list) await assignPendingProjectRole(cell.accountId, email, { projectId: cell.projectId, roleKey: 'member' });
    if (sibling) await assignPendingProjectRole(cell.accountId, email, { projectId: sibling.project_id, roleKey: 'manager' });
    const assignments = await pending();
    expect(assignments).toHaveLength(list ? 0 : sibling ? 2 : 1);
    const applied = await assertIamOperation(cell, operation, list ? {} : { params: { inviteId } }, {
      allowed: projectManager(cell) && cell.role !== 'none',
      output: list ? { pending: [expect.objectContaining({ invite_id: inviteId, email, project_role: 'member', expires_at: null, invited_by_email: null, invite_expired: false })] }
        : { ok: true, invitation_cancelled: true },
      ...(list ? { preview: { pending: '[array]' } } : {}),
      denial: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
      ...(cell.role === 'none' && !inherited(cell) && cell.caller !== 'service-account'
        ? { denialBody: { error: true, status: 403, message: 'You do not have access to this workspace' } } : {}),
    });
    const rows = await db.select({ grants: accountInvitations.bootstrapGrants }).from(accountInvitations).where(eq(accountInvitations.inviteId, inviteId));
    expect(rows).toEqual(!list && applied ? [] : [{ grants }]);
    expect(await pending()).toEqual(!list && applied ? assignments.filter(row => row.project !== cell.projectId) : assignments);
    if (sibling && cell.caller === 'person' && cell.role === 'manager' && cell.policy === 'allow') {
      // A project manager cannot cancel account-only or another project's invitation.
      for (const unrelatedGrants of [[], [{ project_id: sibling.project_id, role: 'member' as const }]]) {
        await db.insert(accountInvitations).values({ inviteId, accountId: cell.accountId, email,
          initialRole: 'member', bootstrapGrants: unrelatedGrants });
        const before = await db.select().from(accountInvitations).where(eq(accountInvitations.inviteId, inviteId));
        const beforeAssignments = await pending();
        const response = await cell.request('access.invites.delete', { params: { inviteId } });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'Invitation not found' });
        expect(await db.select().from(accountInvitations).where(eq(accountInvitations.inviteId, inviteId))).toEqual(before);
        expect(await pending()).toEqual(beforeAssignments);
        await db.delete(accountInvitations).where(eq(accountInvitations.inviteId, inviteId));
      }
    }
  } finally {
    await db.delete(accountInvitations).where(eq(accountInvitations.inviteId, inviteId));
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId),
      eq(roleAssignments.principalType, 'pending'), eq(roleAssignments.principalId, pendingPrincipalId(email))));
    if (sibling) await deleteProjectRows(eq(projectsView.projectId, sibling.project_id));
  }
}])));
