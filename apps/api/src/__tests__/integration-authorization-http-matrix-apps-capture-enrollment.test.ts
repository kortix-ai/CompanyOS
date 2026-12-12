import { afterAll, beforeAll, expect } from 'bun:test';
import { captureDevices, captureEnrollments, captureEnrollmentTokens, captureTenants, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// A Capture device list needs no network to report installed versions.
const previousManifest = config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL;
beforeAll(() => { config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL = ''; });
afterAll(() => { config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL = previousManifest; });

const operations = ['capture.devices.list', 'capture.enrollment_tokens.list', 'capture.enrollments.list', 'capture.storage.get'];
const storage = { mode: 's3', region: 'us-east-1', endpoint: 'http://127.0.0.1:41240', bucket: 'local-capture-metadata', secret_access_key_enc: 'inert-envelope' };
registerAuthorizationMatrix('apps-capture-enrollment', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const accountId = cell.accountId;
  const deviceId = crypto.randomUUID();
  const tokenId = crypto.randomUUID();
  const enrollmentId = crypto.randomUUID();
  const unitId = crypto.randomUUID();
  await db.insert(captureTenants).values({ accountId, enabled: true, storage }).onConflictDoNothing();
  let expected: object;
  let query: Record<string, string> | undefined;
  if (operation === 'capture.devices.list') {
    await db.insert(captureDevices).values([
      { accountId, deviceId, userId: cell.userId, name: 'Local device', machineKeySha256: deviceId, tokenHash: unitId },
      { accountId, name: 'Unlinked device', machineKeySha256: enrollmentId },
    ]);
    expected = { devices: [{ device_id: deviceId, user_id: cell.userId, name: 'Local device', revoked_at: null }], health: { attention: 1, latest_version: null } };
  } else if (operation === 'capture.storage.get') {
    expected = { mode: 's3', region: storage.region, endpoint: storage.endpoint, bucket: storage.bucket, has_secret: true, per_device_scoped: false };
  } else {
    await db.insert(captureEnrollmentTokens).values({ accountId, tokenId, name: 'Local rollout', createdBy: cell.userId, tokenHash: unitId, tokenPrefix: 'fixture-prefix', requireApproval: true });
    // Both operations share the cell's account: only this operation adds a pending row.
    const pending = operation === 'capture.enrollments.list';
    await db.insert(captureEnrollments).values([
      { accountId, tokenId, enrollmentId, machineKeySha256: enrollmentId, principal: 'fixture@example.test', principalName: 'Local person', status: pending ? 'pending' : 'approved', reason: pending ? 'approval_required' : null },
      { accountId, tokenId, machineKeySha256: deviceId, principal: 'declined@example.test', status: 'denied' },
    ]);
    if (operation === 'capture.enrollments.list') {
      query = { status: 'pending' };
      expected = { enrollments: [{ enrollment_id: enrollmentId, token_id: tokenId, token_name: 'Local rollout', principal_name: 'Local person', status: 'pending', reason: 'approval_required' }] };
    } else {
      expected = { tokens: [{ token_id: tokenId, name: 'Local rollout', token_prefix: 'fixture-prefix', state: 'active', device_count: 1, require_approval: true }] };
    }
  }
  const response = await cell.request(operation, { query });
  const noHuman = cell.caller === 'cron' || cell.caller === 'service-account';
  const governed = cell.sessionCaller && cell.caller !== 'my-kortix';
  const management = operation !== 'capture.devices.list';
  // A governed agent's own grant decides its account permission, not the launcher role.
  const allowed = !noHuman && cell.role !== 'none' && (!management || governed || cell.role === 'owner');
  const status = noHuman ? 403 : cell.role === 'none' ? governed ? 404 : 403 : allowed ? 200 : 403;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${status}`) } });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(status);
    const body = await response.json();
    if (allowed) {
      expect(body).toMatchObject(expected);
      const serialized = JSON.stringify(body);
      for (const hidden of [unitId, 'inert-envelope', 'secret_access_key', 'token_hash', 'machine_key_sha256', 'Unlinked device', 'declined@example.test']) {
        expect(serialized).not.toContain(hidden);
      }
    } else if (noHuman) expect(body).toMatchObject({ code: 'capture_no_human' });
    else if (cell.role !== 'none') expect(body).toMatchObject({ code: 'capture_forbidden' });
    else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  expect(await db.select({ enabled: captureTenants.enabled, storage: captureTenants.storage }).from(captureTenants).where(eq(captureTenants.accountId, accountId))).toEqual([{ enabled: true, storage }]);
}])));
