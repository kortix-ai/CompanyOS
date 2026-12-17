// Read model of roles: `kortix.roles` and `kortix.role_permissions`. Every role
// read outside iam/ goes through here.
//
// One reader per table and projection family (KRTX-4587): a caller that
// needs one field reads it off the full row, it does not add a new export.
import { iamRoleActions, iamRoles } from '@kortix/db';
import { and, eq, isNull, or } from 'drizzle-orm';
import { db } from '../shared/db';
import { storedAction } from './workspace-scope';

/** `{ roleAccountId }` of a role the account may bind: a system role or its own. */
export function bindableRoleRow(roleId: string, accountId: string) {
  return db
    .select({ roleAccountId: iamRoles.accountId, key: iamRoles.key })
    .from(iamRoles)
    .where(
      and(eq(iamRoles.roleId, roleId), or(isNull(iamRoles.accountId), eq(iamRoles.accountId, accountId))),
    )
    .limit(1);
}

/** The account's own role row with this id. */
export function customRoleRow(roleId: string, accountId: string) {
  return db
    .select()
    .from(iamRoles)
    .where(and(eq(iamRoles.roleId, roleId), eq(iamRoles.accountId, accountId)))
    .limit(1);
}

/** Every custom role of the account. */
export function accountCustomRoles(accountId: string) {
  return db.select().from(iamRoles).where(eq(iamRoles.accountId, accountId));
}

/** Key, name, description and scope of every seeded system role. */
export function systemRoleDescriptionRows() {
  return db
    .select({
      key: iamRoles.key,
      name: iamRoles.name,
      description: iamRoles.description,
      scopeType: iamRoles.scopeType,
    })
    .from(iamRoles)
    .where(isNull(iamRoles.accountId));
}

/** The actions a role grants, by their legacy names (a renamed `workspace.*` row reads as its legacy name). */
export async function roleActionRows(roleId: string): Promise<Array<{ action: string }>> {
  const rows = await db.select({ action: iamRoleActions.action }).from(iamRoleActions).where(eq(iamRoleActions.roleId, roleId));
  return rows.map((r) => ({ action: storedAction(r.action) }));
}
