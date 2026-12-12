import { afterAll, expect, mock, spyOn } from 'bun:test';
import { accountMembers, projectSecrets, serviceAccounts, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
// eslint-disable-next-line kortix-api/projects-surface -- Synthetic local SQL envelopes only; no reveal or runtime route is called.
import { decryptProjectSecret, encryptProjectSecret } from '../projects/secrets/envelope';
import { insertIntoView } from './helpers/compat-views';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Keep the native HTTP, authentication, authorization and SQL path. Replace
// only the existing delivery seam before importing the assembled application.
// eslint-disable-next-line kortix-api/projects-surface -- Inert delivery collaborator, not a permission replacement.
const sync = await import('../projects/lib/sandbox-env-sync');
const propagation = mock(async (_projectId: string, _options?: { refreshModels?: boolean }) => ({
  ok: true, active_sandboxes: 0, targeted: 0, synced: 0, failed: 0, exported: 0, results: [],
}));
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...sync, propagateProjectSecretsToActiveSandboxes: propagation }));
const providers = await import('../platform/providers');
const provider = spyOn(providers, 'getProvider').mockImplementation(() => { throw new Error('Unexpected provider access'); });
const backend = await import('../sandbox-proxy/backend');
const ingress = spyOn(backend, 'resolveSandboxIngress').mockImplementation(async () => { throw new Error('Unexpected sandbox ingress'); });
// eslint-disable-next-line kortix-api/projects-surface -- Fail closed if the inert propagation seam is bypassed.
const transport = await import('../projects/lib/sandbox-env-transport');
const delivery = spyOn(transport, 'postEnvToDaemon').mockImplementation(async () => { throw new Error('Unexpected runtime delivery'); });
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const people: string[] = [];

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const name = operation === 'secrets.personal.set' ? 'MATRIX_PERSONAL_SET' : 'MATRIX_PERSONAL_DELETE';
  const otherUser = crypto.randomUUID();
  await db.execute(sql`insert into auth.users (id, email) values (${otherUser}::uuid, ${`${otherUser}@example.test`})`);
  people.push(otherUser);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId: otherUser, accountRole: 'member' });
  const otherToken = (await createAccountToken({ accountId: cell.accountId, userId: otherUser, name: 'synthetic-other-person' })).secretKey;
  const [standalone] = cell.caller === 'service-account'
    ? await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)) : [];
  const owner = standalone?.id ?? cell.userId;
  const initial = crypto.randomUUID();
  const replacement = crypto.randomUUID();
  const rows = () => db.select().from(projectSecrets).where(and(eq(projectSecrets.projectId, cell.projectId), eq(projectSecrets.name, name))).orderBy(projectSecrets.secretId);
  await db.insert(projectSecrets).values([
    { projectId: cell.projectId, identifier: name, name, valueEnc: encryptProjectSecret(cell.projectId, crypto.randomUUID()) },
    { projectId: cell.projectId, identifier: name, name, ownerUserId: otherUser, createdBy: otherUser, valueEnc: encryptProjectSecret(cell.projectId, crypto.randomUUID()) },
    ...(operation === 'secrets.personal.delete' ? [{ projectId: cell.projectId, identifier: name, name, ownerUserId: owner, createdBy: owner, valueEnc: encryptProjectSecret(cell.projectId, initial) }] : []),
  ]);
  const before = await rows();
  const untouched = before.filter(row => row.ownerUserId !== owner);
  const calls = propagation.mock.calls.length;
  const response = await cell.request(operation, { params: { name }, ...(operation === 'secrets.personal.set' ? {
    body: { value: initial, active: true, owner_user_id: otherUser, user_id: otherUser },
  } : {}) });
  const allowed = !cell.sessionCaller && (cell.caller === 'service-account' || cell.role !== 'none');
  expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(allowed ? 200 : 403);
  const body = await response.json();
  expect(JSON.stringify(body).includes(initial)).toBe(false);
  expect(JSON.stringify(body).includes(replacement)).toBe(false);
  if (!allowed) {
    expect(body).toMatchObject(cell.sessionCaller ? { code: 'operation_not_for_agents', operation }
      : { code: 'workspace_access_denied' });
    expect(JSON.stringify(await rows()) === JSON.stringify(before)).toBe(true);
    expect(propagation.mock.calls.length).toBe(calls);
  } else {
    expect(propagation.mock.calls.slice(calls)).toEqual([[cell.projectId, { refreshModels: false }]]);
    let current = await rows();
    expect(JSON.stringify(current.filter(row => row.ownerUserId !== owner)) === JSON.stringify(untouched)).toBe(true);
    if (operation === 'secrets.personal.set') {
      expect(body).toMatchObject({ name, identifier: name, configured: true, effective_source: 'mine', mine: { active: true, status: 'ok' } });
      expect(body).not.toHaveProperty('value');
      expect(body).not.toHaveProperty('value_enc');
      const mine = current.find(row => row.ownerUserId === owner);
      if (!mine) throw new Error('Missing own encrypted override');
      expect(mine.createdBy).toBe(owner);
      expect(mine.valueEnc).toMatch(/^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
      expect(mine.valueEnc.includes(initial)).toBe(false);
      expect(decryptProjectSecret(cell.projectId, mine.valueEnc) === initial).toBe(true);
      const updated = await cell.request(operation, { params: { name }, body: { value: replacement, active: false, owner_user_id: otherUser } });
      expect(updated.status).toBe(200);
      const metadata = await updated.json();
      expect(metadata).toMatchObject({ name, configured: true, effective_source: 'shared', mine: { active: false, status: 'ok' } });
      expect(JSON.stringify(metadata).includes(replacement)).toBe(false);
      current = await rows();
      const changed = current.find(row => row.ownerUserId === owner);
      if (!changed) throw new Error('Missing updated own override');
      expect(changed.secretId).toBe(mine.secretId);
      expect(changed.active).toBe(false);
      expect(changed.valueEnc !== mine.valueEnc).toBe(true);
      expect(decryptProjectSecret(cell.projectId, changed.valueEnc) === replacement).toBe(true);
      expect(JSON.stringify(current.filter(row => row.ownerUserId !== owner)) === JSON.stringify(untouched)).toBe(true);
      const inertCalls = propagation.mock.calls.length;
      for (const invalid of [{}, { value: `${replacement}\u0000` }]) {
        const refused = await cell.request(operation, { params: { name }, body: invalid });
        expect(refused.status).toBe(400);
        expect((await refused.text()).includes(replacement)).toBe(false);
        expect(JSON.stringify(await rows()) === JSON.stringify(current)).toBe(true);
        expect(propagation.mock.calls.length).toBe(inertCalls);
      }
    } else {
      expect(body).toEqual({ ok: true });
      expect(current.some(row => row.ownerUserId === owner)).toBe(false);
      const repeated = await cell.request(operation, { params: { name } });
      expect(repeated.status).toBe(200);
      expect(await repeated.json()).toEqual({ ok: true });
      expect(JSON.stringify(await rows()) === JSON.stringify(current)).toBe(true);
    }
    // A second legitimate principal reaches the same URL but only its own
    // row. Supplying another owner in the body never chooses the SQL owner.
    const ownBeforeOther = (await rows()).filter(row => row.ownerUserId !== otherUser);
    const second = await cell.request(operation, { params: { name }, credential: otherToken,
      ...(operation === 'secrets.personal.set' ? { body: { value: crypto.randomUUID(), owner_user_id: owner } } : {}) });
    expect(second.status).toBe(200);
    expect(JSON.stringify((await rows()).filter(row => row.ownerUserId !== otherUser)) === JSON.stringify(ownBeforeOther)).toBe(true);
    expect((await rows()).some(row => row.ownerUserId === otherUser)).toBe(operation === 'secrets.personal.set');
  }
  const stable = await rows();
  const inertCalls = propagation.mock.calls.length;
  const unauthenticated = await cell.request(operation, { params: { name }, credential: 'synthetic-invalid-credential',
    ...(operation === 'secrets.personal.set' ? { body: { value: replacement } } : {}) });
  expect(unauthenticated.status).toBe(401);
  expect(JSON.stringify(await rows()) === JSON.stringify(stable)).toBe(true);
  expect(propagation.mock.calls.length).toBe(inertCalls);
  expect(provider).not.toHaveBeenCalled();
  expect(ingress).not.toHaveBeenCalled();
  expect(delivery).not.toHaveBeenCalled();
  expect(await db.select({ id: sessionLifecycleCommands.commandId }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, cell.projectId))).toEqual([]);
}

registerAuthorizationMatrix('connections-personal-secrets', {
  'secrets.personal.set': cell => contract(cell, 'secrets.personal.set'),
  'secrets.personal.delete': cell => contract(cell, 'secrets.personal.delete'),
});

// Delete the second principal only after the matrix removes its workspaces;
// deleting a workspace's last human member runs the native orphan cleanup.
afterAll(async () => {
  for (const id of people) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});
