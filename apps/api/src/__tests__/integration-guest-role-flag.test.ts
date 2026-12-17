// Real-PostgreSQL tests: the guest role (Drive-style Access Plan AD88) is
// assigned only where `path_access` is on. A guest sees only what is shared
// with them by name, and only Drive-style access shares by name. With the flag
// off, nothing changes: the three routes that write a guest role refuse it
// (400 `guest_needs_path_access`) and write nothing:
// - POST /members {email, role: guest} (an invite or a direct add);
// - PATCH /members/:userId {role: guest};
// - POST /iam/assignments {role_key: guest} (the project or the account role).
// With the flag on, each one writes the guest role. Every fixture is synthetic.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountInvitations, accountMemberships, accounts, projects } from '@kortix/db';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { clearAuthorizeCaches } from '../iam/authorize';
import { accountRoleFor } from '../iam/read-models';
import { config } from '../config';

const { app } = await import('../index');

const ACCOUNT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
/** The account's one workspace. */
const PROJECT = crypto.randomUUID();
let ownerKey = '';

const email = (tag: string) => `guest-flag-${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`;

async function call(method: string, path: string, body: Record<string, unknown>) {
  const res = await app.request(`/v1/accounts/${ACCOUNT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${ownerKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, code: json.code ?? null };
}

async function pathAccess(on: boolean) {
  const metadata = on ? { experimental: { config_volume: true, path_access: true } } : {};
  await db.update(projects).set({ metadata }).where(eq(projects.projectId, PROJECT));
  clearAuthorizeCaches();
}

const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS, platinum: config.PLATINUM_API_KEY };

const guestAssignment = { principal_type: 'user', principal_id: MEMBER, role_key: 'guest', scope_type: 'project', scope_id: PROJECT };

beforeAll(async () => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  // The per-workspace flags decide, not a process switch.
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  // The config volume, which `path_access` requires, is available only with a Platinum key; none is called here.
  config.PLATINUM_API_KEY ||= 'synthetic-platinum-key';
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'guest-role-flag' });
  for (const [id, tag] of [[OWNER, 'owner'], [MEMBER, 'member']] as const) {
    await db.execute(sql`INSERT INTO auth.users (id, email) VALUES (${id}::uuid, ${email(tag)})`);
    await db.insert(accountMemberships).values({ accountId: ACCOUNT, userId: id });
  }
  await assignRole(SYSTEM_ACTOR, ACCOUNT, { principal: { type: 'user', id: OWNER }, roleKey: 'owner', scope: { type: 'account' }, exclusive: true });
  await assignRole(SYSTEM_ACTOR, ACCOUNT, { principal: { type: 'user', id: MEMBER }, roleKey: 'member', scope: { type: 'account' }, exclusive: true });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'guest-flag-workspace', repoUrl: 'https://example.test/workspace.git' });
  ownerKey = (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'guest-flag-owner' })).secretKey;
});

afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  config.PLATINUM_API_KEY = saved.platinum;
  await db.execute(sql`DELETE FROM kortix.account_tokens WHERE account_id = ${ACCOUNT}::uuid`);
  await db.delete(accountInvitations).where(eq(accountInvitations.accountId, ACCOUNT));
  await db.delete(accounts).where(inArray(accounts.accountId, [ACCOUNT]));
  await db.execute(sql`DELETE FROM auth.users WHERE id IN (${OWNER}::uuid, ${MEMBER}::uuid)`);
});

describe('the guest role needs path_access (AD88)', () => {
  test('path_access off: an invite, a role change and an assignment to guest → 400 guest_needs_path_access each; the member stays a member; a member invite still → 201', async () => {
    await pathAccess(false);
    expect(await call('POST', '/members', { email: email('invitee'), role: 'guest' })).toEqual({ status: 400, code: 'guest_needs_path_access' });
    expect(await call('PATCH', `/members/${MEMBER}`, { role: 'guest' })).toEqual({ status: 400, code: 'guest_needs_path_access' });
    expect(await call('POST', '/iam/assignments', guestAssignment)).toEqual({ status: 400, code: 'guest_needs_path_access' });
    expect(await call('POST', '/iam/assignments', { ...guestAssignment, scope_type: 'account', scope_id: null })).toEqual({ status: 400, code: 'guest_needs_path_access' });
    clearAuthorizeCaches();
    expect(await accountRoleFor(ACCOUNT, MEMBER)).toBe('member');
    const invites = await db.select({ role: accountInvitations.initialRole }).from(accountInvitations).where(eq(accountInvitations.accountId, ACCOUNT));
    expect(invites).toEqual([]);
    expect((await call('POST', '/members', { email: email('member'), role: 'member' })).status).toBe(201);
  });

  test('path_access on: the invite → 201; the role change → 200, read back guest', async () => {
    await pathAccess(true);
    expect((await call('POST', '/members', { email: email('guest'), role: 'guest' })).status).toBe(201);
    expect((await call('PATCH', `/members/${MEMBER}`, { role: 'guest' })).status).toBe(200);
    clearAuthorizeCaches();
    expect(await accountRoleFor(ACCOUNT, MEMBER)).toBe('guest');
  });
});
