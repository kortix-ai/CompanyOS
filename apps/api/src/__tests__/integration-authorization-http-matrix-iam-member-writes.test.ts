import { expect } from 'bun:test';
import { accountMembers, iamRoles, roleAssignments } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const operations = ['members.update', 'members.remove'] as const;
registerAuthorizationMatrix('iam-member-writes', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const userId = crypto.randomUUID();
  const remove = operation === 'members.remove';
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId, accountRole: 'member' });
  try {
    const applied = await assertIamOperation(cell, operation, { params: { userId }, ...(remove ? {} : { body: { role: 'admin' } }) }, {
      allowed: accountAdmin(cell) && cell.role !== 'none',
      output: remove ? { ok: true } : { user_id: userId, role: 'admin', account_role: 'admin' },
      denialAction: remove ? 'member.remove' : 'member.update',
      ...(cell.caller === 'service-account' || (cell.role === 'none' && cell.caller !== 'person' && cell.caller !== 'my-kortix') ? { denialBody: { error: 'Forbidden' } } : {}),
    });
    const rows = await db.select({ role: iamRoles.key }).from(roleAssignments).innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
      .where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, userId), eq(roleAssignments.scopeType, 'account')));
    expect(rows).toEqual(remove && applied ? [] : [{ role: !remove && applied ? 'admin' : 'member' }]);
    const directory = await db.select({ userId: accountMembers.userId }).from(accountMembers)
      .where(and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    expect(directory).toEqual(remove && applied ? [] : [{ userId }]);
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, userId)));
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
}])));
