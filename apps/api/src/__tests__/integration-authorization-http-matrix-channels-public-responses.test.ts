import { expect } from 'bun:test';
import { projectSessionPublicShares, projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { publicShareToken, publicShareTokenHash } from '../shared/session-public-shares';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('channels-public-responses', {
  'public_responses.get': async (cell: AuthorizationMatrixCell) => {
    const sessionId = crypto.randomUUID();
    const shareId = crypto.randomUUID();
    const token = publicShareToken(shareId);
    const at = new Date('2026-12-01T12:00:00Z');
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId, createdBy: cell.userId });
    await db.insert(projectSessionPublicShares).values({
      shareId, tokenHash: publicShareTokenHash(token), sessionId, projectId: cell.projectId, accountId: cell.accountId,
      resourceType: 'response', messageId: 'synthetic-response', snapshotAt: at,
      snapshot: { title: 'Synthetic snapshot', markdown: 'Fixture response only', prompt: null, agent_name: 'fixture-agent', model_id: null, responded_at: at.toISOString() },
    });
    // This route is capability-authenticated, not workspace-authenticated. A
    // seeded snapshot is never published: app.request stays inside the process.
    const response = await cell.request('public_responses.get', { params: { token } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ response: { title: 'Synthetic snapshot', markdown: 'Fixture response only', prompt: null, agent_name: 'fixture-agent', model_id: null, responded_at: at.toISOString(), shared_at: at.toISOString() } });
    expect((await cell.request('public_responses.get', { params: { token: publicShareToken(crypto.randomUUID()) } })).status).toBe(404);
    await db.update(projectSessionPublicShares).set({ revokedAt: at }).where(eq(projectSessionPublicShares.shareId, shareId));
    const revoked = await cell.request('public_responses.get', { params: { token } });
    expect(revoked.status).toBe(410);
    expect(await revoked.json()).toEqual({ error: 'Share link revoked' });
  },
});
