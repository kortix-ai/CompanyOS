// Real-PostgreSQL tests for `POST /v1/account-invites/:id/accept` re-entry.
//
// Accepting an already-accepted invite re-ran its bootstrap grants: the SCIM
// group memberships and `exclusive` project roles the inviter staged. A member
// whose group an admin or the IdP removed got it back by clicking the old
// link. Re-entry applies nothing now, and the first accept stamps the invite
// with a compare-and-set that also checks expiry, so an invite that expired
// between the read and the write applies nothing either.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountGroupMembers, accountGroups, accountInvitations, accountMemberships, accounts, projects } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { assignPendingProjectRole, assignRole, listAssignments, SYSTEM_ACTOR } from '../iam/assignments';
import { clearAuthorizeCaches, userIsGuestIn } from '../iam/authorize';
import { accountRoleFor } from '../iam/read-models';
import { autoClaimPendingInvites } from '../accounts/core/app';
import { runWithContext } from '../lib/request-context';
import { setImpersonationContext } from '../shared/impersonation';
import { interleave } from './helpers/interleave';
import { config } from '../config';

const { app } = await import('../index');

const ACCOUNT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
/** The account's one workspace. */
const PROJECT = crypto.randomUUID();
const users: string[] = [];

const email = () => `reaccept-${crypto.randomUUID()}@example.test`;

async function invitee(address: string) {
  const id = crypto.randomUUID();
  await db.execute(sql`
    INSERT INTO auth.users (id, email, raw_app_meta_data, email_confirmed_at)
    VALUES (${id}::uuid, ${address}, '{"provider":"email","providers":["email"]}'::jsonb, now())
  `);
  await db.insert(accounts).values({ accountId: id, name: 'reaccept-invitee-personal' });
  await db.insert(accountMemberships).values({ accountId: id, userId: id });
  users.push(id);
  const { secretKey } = await createAccountToken({ accountId: id, userId: id, name: 'reaccept-invitee' });
  const accept = async (inviteId: string) => {
    const res = await app.request(`/v1/account-invites/${inviteId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretKey}` },
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { id, accept };
}

async function inviteWithGroup(address: string, groupId: string): Promise<string> {
  const [row] = await db
    .insert(accountInvitations)
    .values({
      accountId: ACCOUNT,
      email: address,
      invitedBy: OWNER,
      initialRole: 'member',
      bootstrapGrants: [{ group_id: groupId }],
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    .returning({ inviteId: accountInvitations.inviteId });
  return row!.inviteId;
}

async function inGroup(groupId: string, userId: string): Promise<boolean> {
  const rows = await db
    .select({ userId: accountGroupMembers.userId })
    .from(accountGroupMembers)
    .where(and(eq(accountGroupMembers.groupId, groupId), eq(accountGroupMembers.userId, userId)));
  return rows.length === 1;
}

async function isMember(userId: string): Promise<boolean> {
  const rows = await db
    .select({ userId: accountMemberships.userId })
    .from(accountMemberships)
    .where(and(eq(accountMemberships.accountId, ACCOUNT), eq(accountMemberships.userId, userId)));
  return rows.length === 1;
}

async function newGroup(): Promise<string> {
  const [group] = await db
    .insert(accountGroups)
    .values({ accountId: ACCOUNT, name: `reaccept-${crypto.randomUUID().slice(0, 8)}` })
    .returning({ groupId: accountGroups.groupId });
  return group!.groupId;
}

beforeAll(async () => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'invite-reaccept' });
  await db.execute(sql`INSERT INTO auth.users (id, email) VALUES (${OWNER}::uuid, ${email()})`);
  await db.insert(accountMemberships).values({ accountId: ACCOUNT, userId: OWNER });
  await assignRole(SYSTEM_ACTOR, ACCOUNT, {
    principal: { type: 'user', id: OWNER },
    roleKey: 'owner',
    scope: { type: 'account' },
    exclusive: true,
  });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'reaccept-workspace', repoUrl: 'https://example.test/workspace.git' });
});

afterAll(async () => {
  const all = [ACCOUNT, ...users];
  await db.execute(sql`DELETE FROM kortix.account_tokens WHERE account_id IN (${sql.join(all.map((id) => sql`${id}::uuid`), sql`, `)})`);
  await db.delete(accounts).where(inArray(accounts.accountId, all));
  await db.execute(sql`DELETE FROM auth.users WHERE id IN (${sql.join([OWNER, ...users].map((id) => sql`${id}::uuid`), sql`, `)})`);
});

describe('a guest invite accept keeps the guest a guest (AD88, Strix review 4)', () => {
  test('a staged project:member row converts at the guest tier: the invitee is a guest, with no member row', async () => {
    const projectId = PROJECT;
    const address = email();
    // An earlier project invite staged member on the workspace; the account invite is then sent as guest.
    await assignPendingProjectRole(ACCOUNT, address, { projectId, roleKey: 'member' });
    const user = await invitee(address);
    const [row] = await db
      .insert(accountInvitations)
      .values({ accountId: ACCOUNT, email: address, invitedBy: OWNER, initialRole: 'guest', expiresAt: new Date(Date.now() + 86_400_000) })
      .returning({ inviteId: accountInvitations.inviteId });
    expect((await user.accept(row!.inviteId)).status).toBe(200);
    clearAuthorizeCaches();
    const direct = await listAssignments({ accountId: ACCOUNT, principal: { type: 'user', id: user.id }, scopeType: 'project' });
    expect(direct.filter((r) => r.roleIsSystem && r.objectType === null).map((r) => r.roleKey)).not.toContain('member');
    expect(await userIsGuestIn(user.id, ACCOUNT, projectId)).toBe(true);
  });

  test('Strix review 9: a direct project:manager row written before the person joined converts at the guest tier on a guest accept', async () => {
    const address = email();
    const user = await invitee(address);
    // A row planted for a user outside the account (no route writes one now): the guest accept must not keep it.
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      select ${ACCOUNT}::uuid, 'user', ${user.id}::uuid, role_id, 'project', ${PROJECT}::uuid
        from kortix.roles where account_id is null and scope_type = 'project' and key = 'manager'`);
    const [row] = await db
      .insert(accountInvitations)
      .values({ accountId: ACCOUNT, email: address, invitedBy: OWNER, initialRole: 'guest', expiresAt: new Date(Date.now() + 86_400_000) })
      .returning({ inviteId: accountInvitations.inviteId });
    expect((await user.accept(row!.inviteId)).status).toBe(200);
    clearAuthorizeCaches();
    const direct = await listAssignments({ accountId: ACCOUNT, principal: { type: 'user', id: user.id }, scopeType: 'project' });
    expect(direct.filter((r) => r.roleIsSystem && r.objectType === null).map((r) => r.roleKey)).toEqual(['guest']);
    expect(await userIsGuestIn(user.id, ACCOUNT, PROJECT)).toBe(true);
  });

  test('Strix review 17: a guest invite claimed on sign-in settles a direct project:manager row at the guest tier, as the accept does', async () => {
    const address = email();
    const user = await invitee(address);
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      select ${ACCOUNT}::uuid, 'user', ${user.id}::uuid, role_id, 'project', ${PROJECT}::uuid
        from kortix.roles where account_id is null and scope_type = 'project' and key = 'manager'`);
    await db
      .insert(accountInvitations)
      .values({ accountId: ACCOUNT, email: address, invitedBy: OWNER, initialRole: 'guest', expiresAt: new Date(Date.now() + 86_400_000) });
    expect(await autoClaimPendingInvites(user.id, address)).toBe(1);
    clearAuthorizeCaches();
    expect(await accountRoleFor(ACCOUNT, user.id)).toBe('guest');
    const direct = await listAssignments({ accountId: ACCOUNT, principal: { type: 'user', id: user.id }, scopeType: 'project' });
    expect(direct.filter((r) => r.roleIsSystem && r.objectType === null).map((r) => r.roleKey)).toEqual(['guest']);
    expect(await userIsGuestIn(user.id, ACCOUNT, PROJECT)).toBe(true);
  });

  test('Strix review 18: a guest invite claimed while the invitee acts as the account (act-as) still settles at the guest tier', async () => {
    const address = email();
    const user = await invitee(address);
    await assignPendingProjectRole(ACCOUNT, address, { projectId: PROJECT, roleKey: 'manager' });
    await db
      .insert(accountInvitations)
      .values({ accountId: ACCOUNT, email: address, invitedBy: OWNER, initialRole: 'guest', expiresAt: new Date(Date.now() + 86_400_000) });
    // The act-as grant makes `getMembership` answer owner for this account; the settle reads the real role.
    const claimed = await runWithContext('GET', '/v1/accounts/me', () => {
      setImpersonationContext({ grantId: crypto.randomUUID(), targetAccountId: ACCOUNT, impersonatorUserId: user.id });
      return autoClaimPendingInvites(user.id, address);
    });
    expect(claimed).toBe(1);
    clearAuthorizeCaches();
    expect(await accountRoleFor(ACCOUNT, user.id)).toBe('guest');
    const direct = await listAssignments({ accountId: ACCOUNT, principal: { type: 'user', id: user.id }, scopeType: 'project' });
    expect(direct.filter((r) => r.roleIsSystem && r.objectType === null).map((r) => r.roleKey)).toEqual(['guest']);
  });
});

/** Makes `userId` a guest of ACCOUNT directly, as the owner's later decision, while an older invite stays pending. */
async function makeGuest(userId: string) {
  await db.insert(accountMemberships).values({ accountId: ACCOUNT, userId }).onConflictDoNothing();
  await assignRole(SYSTEM_ACTOR, ACCOUNT, { principal: { type: 'user', id: userId }, roleKey: 'guest', scope: { type: 'account' }, exclusive: true });
  clearAuthorizeCaches();
}

async function pendingInvite(address: string, initialRole: 'member' | 'admin', bootstrapGrants: Array<Record<string, string>> = []): Promise<string> {
  const [row] = await db
    .insert(accountInvitations)
    .values({ accountId: ACCOUNT, email: address, invitedBy: OWNER, initialRole, bootstrapGrants: bootstrapGrants as never, expiresAt: new Date(Date.now() + 86_400_000) })
    .returning({ inviteId: accountInvitations.inviteId });
  return row!.inviteId;
}

describe('a stale invite never lifts a person who joined since (AD88, Strix review 7)', () => {
  test('accepting an older member invite keeps a guest a guest: no role, no bootstrap group, staged rows at the guest tier', async () => {
    const projectId = PROJECT;
    const address = email();
    const user = await invitee(address);
    const groupId = await newGroup();
    const inviteId = await pendingInvite(address, 'member', [{ group_id: groupId }]);
    await assignPendingProjectRole(ACCOUNT, address, { projectId, roleKey: 'member' });
    await makeGuest(user.id);

    const res = await user.accept(inviteId);
    expect(res.status).toBe(200);
    expect(res.body.account_role).toBe('guest');
    expect(res.body.bootstrap_grants_applied).toEqual([]);
    clearAuthorizeCaches();
    expect(await accountRoleFor(ACCOUNT, user.id)).toBe('guest');
    expect(await inGroup(groupId, user.id)).toBe(false);
    expect(await userIsGuestIn(user.id, ACCOUNT, projectId)).toBe(true);
    const direct = await listAssignments({ accountId: ACCOUNT, principal: { type: 'user', id: user.id }, scopeType: 'project' });
    expect(direct.filter((r) => r.roleIsSystem && r.objectType === null).map((r) => r.roleKey)).not.toContain('member');
  });

  test('Strix review 24: an older member invite keeps an account member narrowed to a custom account role, or whose time box lapsed: no role, no bootstrap group', async () => {
    const customRole = crypto.randomUUID();
    await db.execute(sql`
      INSERT INTO kortix.roles (role_id, account_id, key, name, scope_type, is_system)
      VALUES (${customRole}::uuid, ${ACCOUNT}::uuid, ${`narrow-${customRole.slice(0, 8)}`}, 'Synthetic narrow role', 'account', false)`);
    await db.execute(sql`INSERT INTO kortix.role_permissions (role_id, action) VALUES (${customRole}::uuid, 'account.read')`);
    const [narrowedAddress, lapsedAddress] = [email(), email()];
    const narrowed = await invitee(narrowedAddress);
    const lapsed = await invitee(lapsedAddress);
    const groupId = await newGroup();
    const narrowedInvite = await pendingInvite(narrowedAddress, 'member', [{ group_id: groupId }]);
    const lapsedInvite = await pendingInvite(lapsedAddress, 'member', [{ group_id: groupId }]);
    // Since the invites: one person joined and was narrowed to a custom account role; the other joined on a time box that ended.
    await db.insert(accountMemberships).values([{ accountId: ACCOUNT, userId: narrowed.id }, { accountId: ACCOUNT, userId: lapsed.id }]);
    await db.execute(sql`
      INSERT INTO kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      VALUES (${ACCOUNT}::uuid, 'user', ${narrowed.id}::uuid, ${customRole}::uuid, 'account', null)`);
    await db.execute(sql`
      INSERT INTO kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, expires_at)
      SELECT ${ACCOUNT}::uuid, 'user', ${lapsed.id}::uuid, role_id, 'account', null, now() - interval '1 hour'
        FROM kortix.roles WHERE account_id IS NULL AND key = 'member' AND scope_type = 'account'`);
    clearAuthorizeCaches();
    const outcome = async (user: Awaited<ReturnType<typeof invitee>>, inviteId: string) => {
      const res = await user.accept(inviteId);
      clearAuthorizeCaches();
      return { status: res.status, grants: res.body.bootstrap_grants_applied, role: await accountRoleFor(ACCOUNT, user.id), group: await inGroup(groupId, user.id) };
    };
    expect({ narrowed: await outcome(narrowed, narrowedInvite), lapsed: await outcome(lapsed, lapsedInvite) }).toEqual({
      narrowed: { status: 200, grants: [], role: null, group: false },
      lapsed: { status: 200, grants: [], role: null, group: false },
    });
  });

  test('auto-claim of an older manager invite keeps a guest a guest', async () => {
    const address = email();
    const user = await invitee(address);
    await pendingInvite(address, 'admin');
    await makeGuest(user.id);

    expect(await autoClaimPendingInvites(user.id, address)).toBe(1);
    clearAuthorizeCaches();
    expect(await accountRoleFor(ACCOUNT, user.id)).toBe('guest');
  });

  test('the owner adding a person directly retires their pending invite: the old link no longer opens; what it staged converts at the tier set', async () => {
    const address = email();
    const user = await invitee(address);
    const inviteId = await pendingInvite(address, 'admin');
    await assignPendingProjectRole(ACCOUNT, address, { projectId: PROJECT, roleKey: 'member' });
    const { secretKey } = await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'reaccept-owner' });

    // AD88: the guest role is written only where `path_access` is on (iam/guest-role.ts).
    const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS, platinum: config.PLATINUM_API_KEY };
    Object.assign(config, { KORTIX_CONFIG_VOLUMES: '', KORTIX_PATH_ACCESS: '', PLATINUM_API_KEY: config.PLATINUM_API_KEY || 'synthetic-platinum-key' });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: true } } }).where(eq(projects.projectId, PROJECT));
    let added: Response;
    try {
      added = await app.request(`/v1/accounts/${ACCOUNT}/members`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secretKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ email: address, role: 'guest' }),
      });
    } finally {
      await db.update(projects).set({ metadata: {} }).where(eq(projects.projectId, PROJECT));
      Object.assign(config, { KORTIX_CONFIG_VOLUMES: saved.configVolumes, KORTIX_PATH_ACCESS: saved.pathAccess, PLATINUM_API_KEY: saved.platinum });
    }
    expect(added.status).toBe(201);
    const left = await db.select({ inviteId: accountInvitations.inviteId }).from(accountInvitations).where(eq(accountInvitations.inviteId, inviteId));
    expect(left).toEqual([]);
    expect((await user.accept(inviteId)).status).toBe(404);
    clearAuthorizeCaches();
    expect(await accountRoleFor(ACCOUNT, user.id)).toBe('guest');
    expect(await userIsGuestIn(user.id, ACCOUNT, PROJECT)).toBe(true);
    const direct = await listAssignments({ accountId: ACCOUNT, principal: { type: 'user', id: user.id }, scopeType: 'project' });
    expect(direct.filter((r) => r.roleIsSystem && r.objectType === null).map((r) => r.roleKey)).toEqual(['guest']);
  });
});

describe('invite re-entry and expiry (real PostgreSQL)', () => {
  test('re-accepting an accepted invite does not restore a group the admin removed', async () => {
    const address = email();
    const user = await invitee(address);
    const groupId = await newGroup();
    const inviteId = await inviteWithGroup(address, groupId);

    const first = await user.accept(inviteId);
    expect(first.status).toBe(200);
    expect(first.body.already_accepted).toBe(false);
    expect(await inGroup(groupId, user.id)).toBe(true);

    // The admin (or the IdP) removes the member from the group.
    await db
      .delete(accountGroupMembers)
      .where(and(eq(accountGroupMembers.groupId, groupId), eq(accountGroupMembers.userId, user.id)));

    const again = await user.accept(inviteId);
    expect(again.status).toBe(200);
    expect(again.body.already_accepted).toBe(true);
    expect(again.body.bootstrap_grants_applied).toEqual([]);
    expect(await inGroup(groupId, user.id)).toBe(false);
  });

  test('an invite that expires while the accept is in flight applies nothing', async () => {
    const address = email();
    const user = await invitee(address);
    const groupId = await newGroup();
    const inviteId = await inviteWithGroup(address, groupId);

    const outcome = await interleave(
      (tx) =>
        tx.query(`UPDATE kortix.account_invitations SET expires_at = now() - interval '1 minute' WHERE invite_id = $1`, [
          inviteId,
        ]),
      () => user.accept(inviteId),
      'account_invitations',
    );
    expect(outcome.status).toBe(409);
    expect(await isMember(user.id)).toBe(false);
    expect(await inGroup(groupId, user.id)).toBe(false);
  });
});
