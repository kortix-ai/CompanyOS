import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { scimTokens } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';

registerAuthorizationMatrix('iam-scim-revoke', { 'iam.scim_tokens.delete': async (cell) => {
  const tokenId = crypto.randomUUID();
  await db.insert(scimTokens).values({ tokenId, accountId: cell.accountId, name: 'Revocation target',
    secretHash: createHash('sha256').update(tokenId).digest('hex'), publicPrefix: 'synthetic-only' });
  try {
    const applied = await assertIamOperation(cell, 'iam.scim_tokens.delete', { params: { tokenId } }, {
      allowed: accountAdmin(cell), output: { revoked: true },
    });
    const [stored] = await db.select({ name: scimTokens.name, revokedAt: scimTokens.revokedAt }).from(scimTokens).where(eq(scimTokens.tokenId, tokenId));
    expect(stored).toEqual({ name: 'Revocation target', revokedAt: applied ? expect.any(Date) : null });
  } finally {
    await db.delete(scimTokens).where(eq(scimTokens.tokenId, tokenId));
  }
} });
