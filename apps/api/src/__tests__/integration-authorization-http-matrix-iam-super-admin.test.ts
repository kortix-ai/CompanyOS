import { expect } from 'bun:test';
import { accountMembers, accountMemberships } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

registerAuthorizationMatrix('iam-super-admin', { 'iam.members.super_admin.set': async (cell) => {
  const userId = crypto.randomUUID();
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId, accountRole: 'member' });
  try {
    const applied = await assertIamOperation(cell, 'iam.members.super_admin.set', { params: { userId }, body: { isSuperAdmin: true } }, {
      allowed: accountAdmin(cell), output: { user_id: userId, is_super_admin: true },
    });
    const [stored] = await db.select({ flag: accountMemberships.isSuperAdmin }).from(accountMemberships)
      .where(and(eq(accountMemberships.accountId, cell.accountId), eq(accountMemberships.userId, userId)));
    expect(stored).toEqual({ flag: applied });
  } finally {
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
} });
