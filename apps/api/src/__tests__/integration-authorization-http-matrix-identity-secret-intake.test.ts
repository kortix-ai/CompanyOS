import { expect, mock } from 'bun:test';
import { projectSecrets } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { mintSetupLink } from '../setup-links/token';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Keep sandbox delivery offline; link validation and encrypted storage remain real.
// eslint-disable-next-line kortix-api/projects-surface -- Replace only the delivery adapter from the assembled app.
const sync = await import('../projects/lib/sandbox-env-sync');
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...sync, propagateProjectSecretsToActiveSandboxes: async () => ({ ok: true }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const read = 'setup_links.secret.get';
const submit = 'setup_links.secret.submit';
const field = { name: 'SYNTHETIC_MATRIX_SECRET', label: 'Synthetic fixture' };
const link = (cell: AuthorizationMatrixCell, expiresAt?: number) => mintSetupLink(cell.projectId, {
  kind: 'secret', fields: [field], scope: 'connector', uid: null, sid: null,
}, { expiresAt });
// Older than the published one-minute clock-skew allowance.
const expiredLink = (cell: AuthorizationMatrixCell) => link(cell, Date.now() - 120_000).token;
const rows = (projectId: string) => db.select().from(projectSecrets).where(eq(projectSecrets.projectId, projectId));
let clientNumber = 0;
const headers = () => ({ 'x-real-ip': `192.0.2.${++clientNumber}` });

registerAuthorizationMatrix('identity-secret-intake', {
  [read]: async cell => {
    const issued = link(cell);
    const client = headers();
    const response = await cell.request(read, { params: { token: issued.token }, headers: client });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      kind: 'secret', scope: 'connector', fields: [{ ...field, description: null }],
      expires_at: new Date(issued.expiresAt).toISOString(), requester: null,
    });
    const expired = await cell.request(read, { params: { token: expiredLink(cell) }, headers: client });
    expect(expired.status).toBe(410);
    expect(await rows(cell.projectId)).toEqual([]);
  },
  [submit]: async cell => {
    const body = { values: { [field.name]: 'synthetic-only', NOT_REQUESTED: 'ignored' } };
    const client = headers();
    const expired = await cell.request(submit, { params: { token: expiredLink(cell) }, body, headers: client });
    expect(expired.status).toBe(410);
    expect(await rows(cell.projectId)).toEqual([]);

    const live = link(cell);
    // The local DB stores millisecond timestamps; separate issue and write times.
    await Bun.sleep(5);
    const params = { token: live.token };
    const response = await cell.request(submit, { params, body, headers: client });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, saved: [field.name] });
    const stored = await rows(cell.projectId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ identifier: field.name, name: field.name, ownerUserId: null, scope: 'connector' });
    expect(Boolean(stored[0]?.valueEnc && stored[0].valueEnc !== body.values[field.name])).toBe(true);
    const repeated = await cell.request(submit, { params, body, headers: client });
    expect(repeated.status).toBe(409);
    expect(await rows(cell.projectId)).toEqual(stored);
  },
});
