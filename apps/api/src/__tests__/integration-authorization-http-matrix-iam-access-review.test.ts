import { expect } from 'bun:test';
import { accountMembers, projectAccessRequests, projectMembers, roleAssignments } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertIamOperation, inherited, projectManager } from './helpers/authorization-http-matrix-iam';
import { deleteFromView } from './helpers/compat-views';

const operations = ['access_requests.list', 'access_requests.approve', 'access_requests.reject'] as const;
registerAuthorizationMatrix('iam-access-review', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const userId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const list = operation === 'access_requests.list';
  const approve = operation === 'access_requests.approve';
  const email = `${userId}@example.test`;
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${email})`);
  await db.insert(projectAccessRequests).values({ requestId, accountId: cell.accountId, projectId: cell.projectId,
    requesterUserId: userId, requesterEmail: email, message: 'Synthetic access request' });
  const result = { request_id: requestId, account_id: cell.accountId, project_id: cell.projectId,
    requester_user_id: userId, requester_email: email, message: 'Synthetic access request',
    status: list ? 'pending' : approve ? 'approved' : 'rejected' };
  try {
    const applied = await assertIamOperation(cell, operation, { ...(list ? {} : { params: { requestId } }), ...(approve ? { body: { role: 'member' } } : {}) }, {
      allowed: projectManager(cell) && cell.role !== 'none',
      output: list ? { requests: [expect.objectContaining(result)] } : { request: expect.objectContaining(result),
        ...(approve ? { member: { user_id: userId, email, account_role: 'member', project_role: 'member', effective_project_role: 'member', has_implicit_access: false } } : {}) },
      preview: list ? { requests: '[array]' } : { request: '[object]', ...(approve ? { member: '[object]' } : {}) },
      denial: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
      ...(cell.role === 'none' && !inherited(cell) && cell.caller !== 'service-account'
        ? { denialBody: { error: true, status: 403, message: 'You do not have access to this workspace' } } : {}),
    });
    const [stored] = await db.select({ status: projectAccessRequests.status, reviewer: projectAccessRequests.reviewedBy,
      reviewedAt: projectAccessRequests.reviewedAt }).from(projectAccessRequests).where(eq(projectAccessRequests.requestId, requestId));
    expect(stored).toEqual(applied && !list ? { status: approve ? 'approved' : 'rejected', reviewer: cell.userId, reviewedAt: expect.any(Date) }
      : { status: 'pending', reviewer: null, reviewedAt: null });
    const membership = await db.select({ userId: accountMembers.userId }).from(accountMembers)
      .where(and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    expect(membership).toEqual(approve && applied ? [{ userId }] : []);
    const projectMembership = await db.select({ role: projectMembers.projectRole }).from(projectMembers)
      .where(and(eq(projectMembers.projectId, cell.projectId), eq(projectMembers.userId, userId)));
    expect(projectMembership).toEqual(approve && applied ? [{ role: 'member' }] : []);
  } finally {
    await db.delete(projectAccessRequests).where(eq(projectAccessRequests.requestId, requestId));
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, userId)));
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
}])));
