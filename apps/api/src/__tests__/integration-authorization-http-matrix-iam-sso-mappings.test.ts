import { expect } from 'bun:test';
import { accountGroups, accountSsoGroupMappings, accountSsoProviders, creditAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { invalidateAccountBilling } from '../billing/services/billing-cache';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';

const operations = ['iam.sso.mappings.create', 'iam.sso.mappings.delete'] as const;
registerAuthorizationMatrix('iam-sso-mappings', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const groupId = crypto.randomUUID();
  const providerId = crypto.randomUUID();
  const mappingId = crypto.randomUUID();
  const create = operation === 'iam.sso.mappings.create';
  await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: 'Mapping target' });
  await db.insert(accountSsoProviders).values({ ssoProviderId: providerId, accountId: cell.accountId,
    supabaseSsoProviderId: crypto.randomUUID(), name: 'Synthetic local provider', primaryDomain: 'sso.example.test', enforceSso: false });
  await db.insert(creditAccounts).values({ accountId: cell.accountId, demoEnterprise: true }).onConflictDoUpdate({ target: creditAccounts.accountId, set: { demoEnterprise: true } });
  invalidateAccountBilling(cell.accountId);
  if (!create) await db.insert(accountSsoGroupMappings).values({ mappingId, accountId: cell.accountId,
    ssoProviderId: providerId, claimValue: 'synthetic-group', groupId });
  try {
    const applied = await assertIamOperation(cell, operation, create ? { body: { claim_value: 'synthetic-group', group_id: groupId } } : { params: { mappingId } }, {
      allowed: accountAdmin(cell), status: create ? 201 : 200,
      output: create ? { claim_value: 'synthetic-group', group_id: groupId, group_name: 'Mapping target' } : { deleted: true },
    });
    const rows = await db.select({ groupId: accountSsoGroupMappings.groupId, claim: accountSsoGroupMappings.claimValue })
      .from(accountSsoGroupMappings).where(eq(accountSsoGroupMappings.ssoProviderId, providerId));
    expect(rows).toEqual((create ? applied : !applied) ? [{ groupId, claim: 'synthetic-group' }] : []);
  } finally {
    await db.delete(accountSsoProviders).where(eq(accountSsoProviders.ssoProviderId, providerId));
    await db.delete(accountGroups).where(and(eq(accountGroups.accountId, cell.accountId), eq(accountGroups.groupId, groupId)));
    await db.delete(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
    invalidateAccountBilling(cell.accountId);
  }
}])));
