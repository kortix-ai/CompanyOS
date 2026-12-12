import { expect } from 'bun:test';
import { accountInvitations } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertIamOperation, inherited, projectManager } from './helpers/authorization-http-matrix-iam';

const operations = ['access.invites.list', 'access.invites.delete'] as const;
registerAuthorizationMatrix('iam-project-invites', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const inviteId = crypto.randomUUID();
  const email = `${inviteId}@example.test`;
  const list = operation === 'access.invites.list';
  const grants = [{ project_id: cell.projectId, role: 'member' as const }];
  await db.insert(accountInvitations).values({ inviteId, accountId: cell.accountId, email, initialRole: 'member', bootstrapGrants: grants,
    expiresAt: new Date('2099-01-01T00:00:00.000Z') });
  try {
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
  } finally {
    await db.delete(accountInvitations).where(eq(accountInvitations.inviteId, inviteId));
  }
}])));
