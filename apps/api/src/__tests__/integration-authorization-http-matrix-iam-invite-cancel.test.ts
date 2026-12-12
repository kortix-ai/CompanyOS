import { expect } from 'bun:test';
import { accountInvitations } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation, inherited } from './helpers/authorization-http-matrix-iam';

registerAuthorizationMatrix('iam-invite-cancel', { 'invites.cancel': async (cell) => {
  const inviteId = crypto.randomUUID();
  const email = `${inviteId}@example.test`;
  await db.insert(accountInvitations).values({ inviteId, accountId: cell.accountId, email, initialRole: 'member' });
  try {
    const applied = await assertIamOperation(cell, 'invites.cancel', { params: { inviteId } }, {
      allowed: accountAdmin(cell) && cell.role !== 'none', output: { ok: true },
      ...(cell.caller === 'service-account' || (cell.role === 'none' && !inherited(cell)) ? { denialBody: { error: 'Forbidden' } } : {}),
    });
    const rows = await db.select({ email: accountInvitations.email, role: accountInvitations.initialRole })
      .from(accountInvitations).where(eq(accountInvitations.inviteId, inviteId));
    expect(rows).toEqual(applied ? [] : [{ email, role: 'member' }]);
  } finally {
    await db.delete(accountInvitations).where(eq(accountInvitations.inviteId, inviteId));
  }
} });
