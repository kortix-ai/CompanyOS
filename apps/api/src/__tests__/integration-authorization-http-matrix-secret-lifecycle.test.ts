import { expect } from 'bun:test';
import { accountSecretGrants, accountSecretResources } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { decryptAccountSecret, encryptAccountSecret } from '../secrets/account-resource';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Capture the real HTTP response before the held-call audit preview redacts it.
// eslint-disable-next-line kortix-api/layers -- Integration test forwards approved calls to the assembled app.
const { app } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replay: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replay = response.clone();
  return response;
});

const operations = ['secret_resources.create', 'secret_resources.value.set', 'secret_resources.delete', 'secret_resources.grants.delete'];
const original = 'us-east-1';
const rotated = 'us-west-2';

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const creating = operation === 'secret_resources.create';
  const secretId = crypto.randomUUID();
  if (!creating) {
    await db.insert(accountSecretResources).values({ secretId, accountId: cell.accountId, projectId: cell.projectId,
      label: 'Synthetic region', providerId: 'amazon-bedrock', name: 'AWS_REGION', valueEnc: encryptAccountSecret(cell.accountId, original),
      consumer: 'llm_gateway', strategy: 'broker', accessMode: 'members', createdBy: cell.userId });
    if (cell.role !== 'none') await db.insert(accountSecretGrants).values({ secretId, accountId: cell.accountId, userId: cell.userId, grantedBy: cell.userId });
  }
  const snapshot = async () => {
    const rows = await db.select().from(accountSecretResources).where(eq(accountSecretResources.accountId, cell.accountId));
    const grants = await db.select().from(accountSecretGrants).where(eq(accountSecretGrants.accountId, cell.accountId));
    return { rows, grants };
  };
  const before = await snapshot();
  const input: Parameters<AuthorizationMatrixCell['request']>[1] = creating ? { body: { project_id: cell.projectId, access_mode: 'members', label: 'Synthetic region', provider_id: 'amazon-bedrock', name: 'AWS_REGION', value: original, consumer: 'llm_gateway', strategy: 'broker' } }
    : operation === 'secret_resources.value.set' ? { params: { secretId }, body: { value: rotated } }
    : operation === 'secret_resources.grants.delete' ? { params: { secretId, userId: cell.userId } } : { params: { secretId } };
  const response = await cell.request(operation, input);
  const allowed = cell.caller !== 'service-account' && cell.role !== 'none';
  const asked = cell.sessionCaller && (cell.policy.startsWith('ask') || (!creating && cell.policy === 'allow'));
  let changed = false;
  let actual: Response | null = null;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (asked) {
    const id = await cell.approvalId(response, operation);
    expect(await snapshot()).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
    else if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    else {
      replay = null;
      await cell.runHeldCall(id);
      changed = allowed;
      expect(await cell.held(id)).toMatchObject(allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
        : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      actual = replay;
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? creating ? 201 : 200 : 403);
    changed = allowed;
    actual = response;
  }
  if (changed) {
    if (!actual) throw new Error('Missing executed HTTP response');
    expect(actual.status).toBe(creating ? 201 : 200);
    const body = await actual.json();
    expect(body).toMatchObject(operation === 'secret_resources.delete' ? { ok: true } : { name: 'AWS_REGION', provider_id: 'amazon-bedrock' });
    expect(JSON.stringify(body)).not.toContain(rotated);
    const state = await snapshot();
    const id = creating ? body.secret_id : secretId;
    const after = { rows: state.rows.filter(row => row.secretId === id), grants: state.grants.filter(grant => grant.secretId === id) };
    if (operation === 'secret_resources.delete') {
      expect(after.rows).toHaveLength(0);
      expect(after.grants).toHaveLength(0);
    } else {
      expect(after.rows).toHaveLength(1);
      const row = after.rows[0];
      if (!row) throw new Error('Missing persisted resource');
      expect(row.valueEnc).not.toBe(operation === 'secret_resources.value.set' ? rotated : original);
      expect(decryptAccountSecret(cell.accountId, row.valueEnc)).toBe(operation === 'secret_resources.value.set' ? rotated : original);
      expect(after.grants).toHaveLength(operation === 'secret_resources.grants.delete' ? 0 : 1);
    }
  } else expect(await snapshot()).toEqual(before);
}

registerAuthorizationMatrix('secret-resource-lifecycle', Object.fromEntries(operations.map(operation => [operation, (cell: AuthorizationMatrixCell) => contract(cell, operation)])),
  { repoUrl: 'file:///nonexistent/secret-resource-lifecycle.git' });
