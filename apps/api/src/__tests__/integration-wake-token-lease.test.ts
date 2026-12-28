import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken, validateAccountToken } from '../repositories/account-tokens';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let project: SeededProject;
const session = crypto.randomUUID();
const user = crypto.randomUUID();
let secret: string;
let tokenId: string;
beforeAll(async () => {
  project = await seedProject('wake-token-lease');
  await db.execute(sql`insert into kortix.project_sessions
    (session_id, account_id, project_id, branch_name, agent_name, status, created_by)
    values (${session}, ${project.account_id}::uuid, ${project.project_id}::uuid, ${session}, 'default', 'stopped', ${user}::uuid)`);
  const token = await createAccountToken({ accountId: project.account_id, userId: user, projectId: project.project_id, sessionId: session, name: 'wake-lease-test' });
  secret = token.secretKey;
  tokenId = token.tokenId;
  await db.execute(sql`insert into kortix.session_sandboxes
    (sandbox_id, session_id, account_id, project_id, external_id, provider, status)
    values (${session}::uuid, ${session}, ${project.account_id}::uuid, ${project.project_id}::uuid, ${`wake-${session}`}, 'platinum', 'stopped')`);
});
afterAll(async () => {
  await db.execute(sql`update kortix.project_sessions set metadata = jsonb_build_object('deletedAt', now()) where session_id = ${session}`);
  await db.execute(sql`delete from kortix.session_sandboxes where sandbox_id = ${session}::uuid`);
  await db.execute(sql`delete from kortix.account_tokens where session_id = ${session}`);
  await db.execute(sql`delete from kortix.project_sessions where session_id = ${session}`);
  await removeSeeded([project]);
});
async function lease(metadata: Record<string, unknown>, status = 'stopped') {
  await db.execute(sql`update kortix.session_sandboxes set metadata = ${JSON.stringify(metadata)}::jsonb, status = ${status} where sandbox_id = ${session}::uuid`);
}
test('parked credential works only during the bounded wake claim, never after expiry, cleanup or revocation', async () => {
  const now = Date.now();
  const claim = { runtimeWakeId: crypto.randomUUID(), runtimeWakeStartedAt: new Date(now).toISOString(), runtimeWakeLeaseExpiresAt: new Date(now + 240_000).toISOString() };
  expect((await validateAccountToken(secret)).isValid).toBe(false);
  await lease(claim);
  expect((await validateAccountToken(secret)).isValid).toBe(true);
  for (const metadata of [
    { ...claim, runtimeWakeId: '' },
    { ...claim, runtimeWakeStartedAt: 'garbage' },
    { ...claim, runtimeWakeStartedAt: new Date(now + 60_000).toISOString() },
    { ...claim, runtimeWakeStartedAt: new Date(now - 13 * 60_000).toISOString() },
    { ...claim, runtimeWakeLeaseExpiresAt: new Date(now - 1).toISOString() },
    { ...claim, runtimeWakeLeaseExpiresAt: 'garbage' },
    { ...claim, runtimeWakeLeaseExpiresAt: new Date(now + 600_000).toISOString() },
    { ...claim, runtimeWakeCleanupId: crypto.randomUUID() },
  ]) {
    await lease(metadata);
    expect((await validateAccountToken(secret)).isValid).toBe(false);
  }
  // A valid claim on another account, project or session is not this token's lease.
  for (const column of ['account_id', 'project_id', 'session_id']) {
    await lease(claim);
    const original = column === 'account_id' ? project.account_id : column === 'project_id' ? project.project_id : session;
    await db.execute(sql`update kortix.session_sandboxes set ${sql.identifier(column)} = ${crypto.randomUUID()} where sandbox_id = ${session}::uuid`);
    try {
      expect((await validateAccountToken(secret)).isValid).toBe(false);
    } finally {
      await db.execute(sql`update kortix.session_sandboxes set ${sql.identifier(column)} = ${original} where sandbox_id = ${session}::uuid`);
    }
  }
  await lease(claim, 'archived');
  expect((await validateAccountToken(secret)).isValid).toBe(false);
  await lease(claim);
  await db.execute(sql`update kortix.account_tokens set revoked_at = now() where token_id = ${tokenId}::uuid`);
  expect((await validateAccountToken(secret)).isValid).toBe(false);
});
