import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountInvitations, accountMemberships, roleAssignments } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { assignPendingProjectRole, assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { pendingPrincipalId } from '../iam/actor';
import { createAccountToken } from '../repositories/account-tokens';
import { createScimToken } from '../repositories/scim';
import { enableLocalScim } from './helpers/scim-directory-contract';
import { localTestDatabaseUrl, removeSeeded, seedAccount, seedProject, type SeededProject } from './helpers/integration-fixtures';
import { accountsView, deleteAccountRows } from '../workspaces/rows';
import { interleave } from './helpers/interleave';

// Real HTTP adapters and PostgreSQL. The local test profile disables email delivery.
// eslint-disable-next-line kortix-api/layers -- Integration test exercises the assembled HTTP application.
const { app } = await import('../app');
const people: string[] = [];
const personalAccounts: string[] = [];
enableLocalScim();
const owner = crypto.randomUUID();
const manager = crypto.randomUUID();
let project: SeededProject;
let sibling: SeededProject;
let ownerToken: string;
let managerToken: string;
const expired = new Date('2000-01-01T00:00:00Z');
const request = async (method: string, path: string, token: string, body?: object): Promise<Response> => app.request(path, {
  method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const route = (id: string, resend = false) => `/v1/projects/${project.project_id}/access/pending-invites/${id}${resend ? '/resend' : ''}`;
const read = async (id: string) => (await db.select().from(accountInvitations).where(eq(accountInvitations.inviteId, id)))[0];
const pending = (email: string) => db.select().from(roleAssignments).where(and(
  eq(roleAssignments.accountId, project.account_id), eq(roleAssignments.principalType, 'pending'),
  eq(roleAssignments.principalId, pendingPrincipalId(email)),
)).orderBy(roleAssignments.assignmentId);
async function createProjectInvite() {
  const email = `${crypto.randomUUID()}@example.test`;
  const response = await request('POST', `/v1/projects/${project.project_id}/access/invite`, managerToken, { email, role: 'member' });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || !('invite_id' in body) || typeof body.invite_id !== 'string') throw new Error('Missing invitation id');
  return { id: body.invite_id, email };
}
async function accountInvite(options: { inviter?: string; initialRole?: 'member' | 'admin'; grants?: NonNullable<typeof accountInvitations.$inferInsert.bootstrapGrants> } = {}) {
  const email = `${crypto.randomUUID()}@example.test`;
  const [row] = await db.insert(accountInvitations).values({ accountId: project.account_id, email,
    invitedBy: options.inviter ?? owner, initialRole: options.initialRole ?? 'member', expiresAt: expired,
    bootstrapGrants: options.grants ?? [{ project_id: project.project_id, role: 'member' }],
  }).returning();
  await assignPendingProjectRole(project.account_id, email, { projectId: project.project_id, roleKey: 'member' });
  await assignPendingProjectRole(project.account_id, email, { projectId: sibling.project_id, roleKey: 'manager' });
  return row;
}
beforeAll(async () => {
  localTestDatabaseUrl();
  project = await seedProject('invitation-boundary');
  sibling = await seedProject('invitation-boundary-sibling', { accountId: project.account_id });
  for (const id of [owner, manager]) {
    await db.execute(sql`insert into auth.users (id, email) values (${id}::uuid, ${`${id}@example.test`})`);
    await db.insert(accountMemberships).values({ accountId: project.account_id, userId: id });
    await assignRole(SYSTEM_ACTOR, project.account_id, { principal: { type: 'user', id },
      roleKey: id === owner ? 'owner' : 'member', scope: { type: 'account' }, exclusive: true });
  }
  await assignRole(SYSTEM_ACTOR, project.account_id, { principal: { type: 'user', id: manager },
    roleKey: 'manager', scope: { type: 'project', id: project.project_id }, exclusive: true });
  ownerToken = (await createAccountToken({ accountId: project.account_id, userId: owner, name: 'boundary-owner' })).secretKey;
  managerToken = (await createAccountToken({ accountId: project.account_id, userId: manager, name: 'boundary-manager' })).secretKey;
});
afterAll(async () => {
  await removeSeeded([project, sibling]);
  for (const id of personalAccounts) await deleteAccountRows(eq(accountsView.accountId, id));
  for (const id of [owner, manager, ...people]) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});

test('project removal preserves the account invitation after merging its project grant', async () => {
  const invite = await accountInvite({ grants: [] });
  const response = await request('POST', `/v1/projects/${project.project_id}/access/invite`, managerToken, { email: invite.email, role: 'manager' });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ invite_id: invite.inviteId });
  const before = await read(invite.inviteId);
  const assignments = await pending(invite.email);
  const removed = await request('DELETE', route(invite.inviteId), managerToken);
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ ok: true, invitation_cancelled: false });
  expect(await read(invite.inviteId)).toEqual({ ...before, bootstrapGrants: [] });
  expect(await pending(invite.email)).toEqual(assignments.filter(row => row.scopeId !== project.project_id));
});

test('inviter identity alone does not permit whole-invitation cancellation', async () => {
  const invite = await accountInvite({ inviter: manager });
  const removed = await request('DELETE', route(invite.inviteId), managerToken);
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ ok: true, invitation_cancelled: false });
  expect(await read(invite.inviteId)).toEqual({ ...invite, bootstrapGrants: [] });
});

for (const shape of ['plain', 'shared', 'admin', 'group', 'account-expiry'] as const) test(`project resend preserves ${shape} account invitation state and acceptance deadline`, async () => {
  const grants = [{ project_id: project.project_id, role: 'member' as const }];
  const invite = await accountInvite({ initialRole: shape === 'admin' ? 'admin' : 'member',
    grants: shape === 'shared' ? [...grants, { project_id: sibling.project_id, role: 'manager' }] : grants });
  if (shape === 'group') await db.execute(sql`update kortix.account_invitations set bootstrap_grants = bootstrap_grants || ${JSON.stringify([{ group_id: crypto.randomUUID() }])}::jsonb where invite_id = ${invite.inviteId}::uuid`);
  if (shape === 'account-expiry') await db.execute(sql`update kortix.account_invitations set bootstrap_grants = bootstrap_grants || '[{"account_expires_at":"2099-01-01T00:00:00Z"}]'::jsonb where invite_id = ${invite.inviteId}::uuid`);
  const before = await read(invite.inviteId);
  const assignments = await pending(invite.email);
  const response = await request('POST', route(invite.inviteId, true), managerToken);
  expect(response.status).toBe(403);
  expect(await read(invite.inviteId)).toEqual(before);
  expect(await pending(invite.email)).toEqual(assignments);
});

test('project-created invitation can be renewed and cancelled by its project manager', async () => {
  const { id, email } = await createProjectInvite();
  await db.update(accountInvitations).set({ expiresAt: expired }).where(eq(accountInvitations.inviteId, id));
  const resent = await request('POST', route(id, true), managerToken);
  expect(resent.status).toBe(200);
  expect((await read(id))?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  expect(await pending(email)).toHaveLength(1);
  const removed = await request('DELETE', route(id), managerToken);
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ ok: true, invitation_cancelled: true });
  expect(await read(id)).toBeUndefined();
  expect(await pending(email)).toEqual([]);
});

for (const shape of ['admin', 'group', 'account-expiry'] as const) test(`project provenance does not authorize renewal of a ${shape} envelope`, async () => {
  const { id } = await createProjectInvite();
  if (shape === 'admin') await db.update(accountInvitations).set({ initialRole: 'admin' }).where(eq(accountInvitations.inviteId, id));
  else {
    const extra = shape === 'group' ? { group_id: crypto.randomUUID() } : { account_expires_at: '2099-01-01T00:00:00Z' };
    await db.execute(sql`update kortix.account_invitations set bootstrap_grants = bootstrap_grants || ${JSON.stringify([extra])}::jsonb where invite_id = ${id}::uuid`);
  }
  const before = await read(id);
  expect((await request('POST', route(id, true), managerToken)).status).toBe(403);
  expect(await read(id)).toEqual(before);
  expect(await (await request('DELETE', route(id), managerToken)).json()).toEqual({ ok: true, invitation_cancelled: false });
  expect(await read(id)).toEqual({ ...before, bootstrapGrants: (before?.bootstrapGrants ?? []).filter(grant => !('project_id' in grant)) });
});

test('removing its project grant makes the same invitation unavailable to project management', async () => {
  const invite = await accountInvite();
  expect((await request('DELETE', route(invite.inviteId), managerToken)).status).toBe(200);
  const before = await read(invite.inviteId);
  const assignments = await pending(invite.email);
  for (const method of ['DELETE', 'POST']) {
    expect((await request(method, route(invite.inviteId, method === 'POST'), managerToken)).status).toBe(404);
    expect(await read(invite.inviteId)).toEqual(before);
    expect(await pending(invite.email)).toEqual(assignments);
  }
});

test('adding a second project prevents project-only renewal and preserves that project on removal', async () => {
  const { id, email } = await createProjectInvite();
  await db.update(accountInvitations).set({ expiresAt: expired, bootstrapGrants: [
    { project_id: project.project_id, role: 'member' }, { project_id: sibling.project_id, role: 'manager' },
  ] }).where(eq(accountInvitations.inviteId, id));
  await assignPendingProjectRole(project.account_id, email, { projectId: sibling.project_id, roleKey: 'manager' });
  const before = await read(id);
  const assignments = await pending(email);
  expect((await request('POST', route(id, true), managerToken)).status).toBe(403);
  expect(await read(id)).toEqual(before);
  expect((await request('DELETE', route(id), managerToken)).status).toBe(200);
  expect(await read(id)).toEqual({ ...before, bootstrapGrants: [{ project_id: sibling.project_id, role: 'manager' }] });
  expect(await pending(email)).toEqual(assignments.filter(row => row.scopeId === sibling.project_id));
});

test('account inviter can renew through the project route and manage through account routes', async () => {
  const invite = await accountInvite({ initialRole: 'admin' });
  expect((await request('POST', route(invite.inviteId, true), ownerToken)).status).toBe(200);
  expect((await read(invite.inviteId))?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  expect((await request('POST', `/v1/accounts/${project.account_id}/invites/${invite.inviteId}/resend`, ownerToken)).status).toBe(200);
  expect((await request('DELETE', `/v1/accounts/${project.account_id}/invites/${invite.inviteId}`, ownerToken)).status).toBe(200);
  expect(await read(invite.inviteId)).toBeUndefined();
});

test('an unchanged legacy account write still transfers invitation management', async () => {
  const { id } = await createProjectInvite();
  await db.execute(sql`update kortix.account_invitations set invited_by = invited_by, initial_role = initial_role where invite_id = ${id}::uuid`);
  const before = await read(id);
  expect(before?.createdForProjectId).toBeNull();
  expect((await request('POST', route(id, true), managerToken)).status).toBe(403);
  expect(await read(id)).toEqual(before);
});

test('directory provisioning takes over project invitation management', async () => {
  const { id, email } = await createProjectInvite();
  const { secret } = await createScimToken({ accountId: project.account_id, name: 'boundary-directory', createdBy: owner });
  const provisioned = await request('POST', `/scim/v2/accounts/${project.account_id}/Users`, secret, {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: email, active: true,
  });
  expect(provisioned.status).toBe(201);
  const before = await read(id);
  expect((await request('POST', route(id, true), managerToken)).status).toBe(403);
  expect(await read(id)).toEqual(before);
  expect(await (await request('DELETE', route(id), managerToken)).json()).toEqual({ ok: true, invitation_cancelled: false });
  expect(await read(id)).toEqual({ ...before, bootstrapGrants: [] });
});

test('project renewal does not extend the staged project membership deadline', async () => {
  const { id, email } = await createProjectInvite();
  const grantExpiry = new Date('2099-01-01T00:00:00Z');
  const grant = { project_id: project.project_id, role: 'member' as const, expires_at: grantExpiry.toISOString() };
  await db.update(accountInvitations).set({ expiresAt: expired, bootstrapGrants: [grant] }).where(eq(accountInvitations.inviteId, id));
  await assignPendingProjectRole(project.account_id, email, { projectId: project.project_id, roleKey: 'member', expiresAt: grantExpiry });
  const assignments = await pending(email);
  expect((await request('POST', route(id, true), managerToken)).status).toBe(200);
  expect((await read(id))?.bootstrapGrants).toEqual([grant]);
  expect(await pending(email)).toEqual(assignments);
});

test('account resend takes over project invitation management', async () => {
  const { id } = await createProjectInvite();
  expect((await request('POST', `/v1/accounts/${project.account_id}/invites/${id}/resend`, ownerToken)).status).toBe(200);
  const before = await read(id);
  expect((await request('POST', route(id, true), managerToken)).status).toBe(403);
  expect(await read(id)).toEqual(before);
});

for (const method of ['DELETE', 'POST'] as const) test(`${method} rechecks concurrent account edits before applying a project mutation`, async () => {
  const { id } = await createProjectInvite();
  const response = await interleave(
    tx => tx.query('update kortix.account_invitations set initial_role = $1, expires_at = $2 where invite_id = $3', ['admin', expired, id]),
    () => request(method, route(id, method === 'POST'), managerToken),
    'account_invitations',
  );
  expect(response.status).toBe(method === 'POST' ? 403 : 200);
  const after = await read(id);
  expect(after?.initialRole).toBe('admin');
  expect(after?.expiresAt).toEqual(expired);
  expect(after?.bootstrapGrants).toEqual(method === 'POST' ? [{ project_id: project.project_id, role: 'member' }] : []);
});

for (const method of ['DELETE', 'POST'] as const) test(`${method} refuses an already accepted project invitation`, async () => {
  const { id, email } = await createProjectInvite();
  await db.update(accountInvitations).set({ acceptedAt: new Date() }).where(eq(accountInvitations.inviteId, id));
  const before = await read(id);
  const assignments = await pending(email);
  expect((await request(method, route(id, method === 'POST'), managerToken)).status).toBe(409);
  expect(await read(id)).toEqual(before);
  expect(await pending(email)).toEqual(assignments);
});

test('refused project renewal leaves an expired account invitation unacceptable', async () => {
  const invite = await accountInvite({ initialRole: 'admin' });
  expect((await request('POST', route(invite.inviteId, true), managerToken)).status).toBe(403);
  const user = crypto.randomUUID();
  people.push(user);
  await db.execute(sql`insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data)
    values (${user}::uuid, ${invite.email}, now(), '{"provider":"email","providers":["email"]}'::jsonb)`);
  const personal = await seedAccount('invitation-acceptance');
  personalAccounts.push(personal);
  await db.insert(accountMemberships).values({ accountId: personal, userId: user });
  const token = (await createAccountToken({ accountId: personal, userId: user, name: 'boundary-invitee' })).secretKey;
  const response = await request('POST', `/v1/account-invites/${invite.inviteId}/accept`, token);
  expect(response.status).toBe(410);
  expect(await response.json()).toMatchObject({ error: 'This invite has expired. Ask the owner to send a new one.' });
  expect(await read(invite.inviteId)).toEqual(invite);
  expect(await db.select().from(accountMemberships).where(and(eq(accountMemberships.accountId, project.account_id), eq(accountMemberships.userId, user)))).toEqual([]);
});

test('account re-invite takes over project invitation management', async () => {
  const { id, email } = await createProjectInvite();
  const replaced = await request('POST', `/v1/accounts/${project.account_id}/members`, ownerToken, {
    email, role: 'member', project_grants: [{ project_id: project.project_id, role: 'member' }],
  });
  expect(replaced.status).toBe(201);
  const before = await read(id);
  expect((await request('POST', route(id, true), managerToken)).status).toBe(403);
  expect(await read(id)).toEqual(before);
  expect(await (await request('DELETE', route(id), managerToken)).json()).toEqual({ ok: true, invitation_cancelled: false });
  expect(await read(id)).toEqual({ ...before, bootstrapGrants: [] });
});
