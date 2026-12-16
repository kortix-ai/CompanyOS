/**
 * Integration test (real Postgres, the real app): the guest role (Drive-style
 * Access Plan AD88) closes "everyone in the workspace" on every reader, and a
 * role change leaves no row that outranks the new rung. Strix findings 2, 3
 * and 4 of PR #14665.
 *
 * - Finding 2: the notification access check (`maySeeSessions`), which the
 *   notification fan-out, @mentions, Space posts and peer messages all ask,
 *   built its subject with no guest verdict. A session shared with the whole
 *   workspace reached a guest's inbox.
 * - Finding 3: the audit log text search (`auditSearchOpenToSql`) built the
 *   session list rule with no guest verdict.
 * - Finding 4: demoting a member to guest kept their direct `project:member`
 *   row, so they kept member access. Promotion removes a direct `guest` row.
 *   On a split_pending account each project keeps its reach at the new rung.
 *
 * Every fixture is synthetic (`example.test`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, auditEventsAll, projectSessionGrants, projectSessions } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { clearAuthorizeCaches, userIsGuestIn } from '../iam/authorize';
import { listAssignments } from '../iam/assignments';
import { filterSessionRecipients, loadSessionAccessRows, mayPromptSessions, maySeeSessions } from '../notifications/access';
import { auditSearchOpenToSql } from '../projects/lib/private-work';
import { createAccountToken } from '../repositories/account-tokens';
import { flushAuditEvents, recordAuditEvent } from '../shared/audit';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const OWNER = crypto.randomUUID();
const CREATOR = crypto.randomUUID(); // member, creates the shared sessions
const MEMBER = crypto.randomUUID(); // member, named nowhere
const GUEST = crypto.randomUUID(); // account guest on the sole workspace
const DEMOTED = crypto.randomUUID(); // member with a direct project:member row
const LEGACY_OWNER = crypto.randomUUID();
const LEGACY_DEMOTED = crypto.randomUUID(); // member of a split_pending account, project:member on project A
const USERS = [OWNER, CREATOR, MEMBER, GUEST, DEMOTED, LEGACY_OWNER, LEGACY_DEMOTED];

let sole: SeededProject;
let legacyA: SeededProject;
let legacyB: SeededProject;
const ids = { shared: crypto.randomUUID(), named: crypto.randomUUID(), own: crypto.randomUUID() };
const WORD = `wombat${crypto.randomUUID().slice(0, 6)}`;
let ownerKey = '';
let legacyOwnerKey = '';

async function grantProjectRole(accountId: string, projectId: string, userId: string, key: 'member' | 'guest') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    select ${accountId}::uuid, 'user', ${userId}::uuid, role_id, 'project', ${projectId}::uuid
      from kortix.roles where account_id is null and scope_type = 'project' and key = ${key}`);
}

/** The person's direct system project role keys, per project. */
async function directProjectRoles(accountId: string, userId: string): Promise<Record<string, string[]>> {
  const rows = await listAssignments({ accountId, principal: { type: 'user', id: userId }, scopeType: 'project' });
  const out: Record<string, string[]> = {};
  for (const row of rows) {
    if (!row.roleIsSystem || row.objectType !== null || !row.scopeId) continue;
    (out[row.scopeId] ??= []).push(row.roleKey);
  }
  for (const keys of Object.values(out)) keys.sort();
  return out;
}

async function setRole(key: string, accountId: string, userId: string, role: string) {
  const res = await app.request(`/v1/accounts/${accountId}/members/${userId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ role }),
  });
  clearAuthorizeCaches();
  return res.status;
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-guest-closures');
  sole = await seedProject('guest-closures');
  legacyA = await seedProject('guest-closures-legacy-a');
  legacyB = await seedProject('guest-closures-legacy-b', { accountId: legacyA.account_id });
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${id}::uuid, ${`guest-closures-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: sole.account_id, accountRole: 'owner' as const },
    { userId: CREATOR, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: MEMBER, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: GUEST, accountId: sole.account_id, accountRole: 'guest' as const },
    { userId: DEMOTED, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: LEGACY_OWNER, accountId: legacyA.account_id, accountRole: 'owner' as const },
    { userId: LEGACY_DEMOTED, accountId: legacyA.account_id, accountRole: 'member' as const },
  ]);
  await grantProjectRole(sole.account_id, sole.project_id, DEMOTED, 'member');
  await grantProjectRole(legacyA.account_id, legacyA.project_id, LEGACY_DEMOTED, 'member');

  const base = { accountId: sole.account_id, projectId: sole.project_id, createdBy: CREATOR };
  await db.insert(projectSessions).values([
    { ...base, sessionId: ids.shared, branchName: ids.shared, visibility: 'project', metadata: { name: `${WORD} launch plan` } },
    { ...base, sessionId: ids.named, branchName: ids.named, visibility: 'restricted' },
    { ...base, createdBy: GUEST, sessionId: ids.own, branchName: ids.own, visibility: 'private' },
  ]);
  await db.insert(projectSessionGrants).values({ sessionId: ids.named, principalType: 'member', principalId: GUEST });
  for (const sessionId of [ids.shared, ids.named]) {
    await recordAuditEvent({
      accountId: sole.account_id,
      projectId: sole.project_id,
      sessionId,
      actorType: 'agent',
      action: 'agent.tool.bash',
      resourceType: 'agent_event',
      resourceId: crypto.randomUUID(),
      inputSummary: { path: `/work/${WORD}.md` },
    } as never);
  }
  await flushAuditEvents({ waitMs: 2_000 });
  ownerKey = (await createAccountToken({ accountId: sole.account_id, userId: OWNER, name: 'guest-closures-owner', agentGrant: null as never })).secretKey;
  legacyOwnerKey = (await createAccountToken({ accountId: legacyA.account_id, userId: LEGACY_OWNER, name: 'guest-closures-legacy', agentGrant: null as never })).secretKey;
  clearAuthorizeCaches();
}, 60_000);

afterAll(async () => {
  if (!sole) return;
  await db.delete(projectSessions).where(eq(projectSessions.accountId, sole.account_id));
  await removeSeeded([sole, legacyB, legacyA]);
  await db.execute(sql`delete from auth.users where id in (${sql.join(USERS.map((id) => sql`${id}::uuid`), sql`, `)})`);
});

describe('notification access closes the workspace audience to a guest (finding 2)', () => {
  test('the subject knows the guest: userIsGuestIn answers true for the guest, false for a member', async () => {
    expect(await userIsGuestIn(GUEST, sole.account_id, sole.project_id)).toBe(true);
    expect(await userIsGuestIn(MEMBER, sole.account_id, sole.project_id)).toBe(false);
  });

  test('maySeeSessions: a member sees the shared session; a guest sees only the session named to them and their own', async () => {
    const rows = [...(await loadSessionAccessRows(Object.values(ids))).values()];
    expect((await maySeeSessions(MEMBER, rows)).has(ids.shared)).toBe(true);
    const seen = await maySeeSessions(GUEST, rows);
    expect([...seen].sort()).toEqual([ids.named, ids.own].sort());
  });

  test('the notification fan-out (filterSessionRecipients) drops the guest for the shared session', async () => {
    const shared = (await loadSessionAccessRows([ids.shared])).get(ids.shared)!;
    expect(await filterSessionRecipients(shared, [MEMBER, GUEST])).toEqual([MEMBER]);
  });

  test('peer messages and prompts (mayPromptSessions): the guest prompts no session shared with everyone', async () => {
    expect((await mayPromptSessions(GUEST, sole.account_id, [ids.shared])).has(ids.shared)).toBe(false);
    expect((await mayPromptSessions(MEMBER, sole.account_id, [ids.shared])).has(ids.shared)).toBe(true);
  });
});

describe('the audit log search closes the workspace audience to a guest (finding 3)', () => {
  const searchable = async (userId: string) => {
    const open = await auditSearchOpenToSql({
      accountId: sole.account_id,
      reader: { userId, bound: null, agentPrincipal: false },
      managesProject: async () => false,
    });
    const rows = await db
      .select({ sessionId: auditEventsAll.sessionId })
      .from(auditEventsAll)
      .where(and(eq(auditEventsAll.accountId, sole.account_id), open ?? sql`true`));
    return new Set(rows.map((row) => row.sessionId));
  };

  test("a member's search returns the shared session's rows; a guest's returns only the session named to them", async () => {
    const member = await searchable(MEMBER);
    expect(member.has(ids.shared)).toBe(true);
    const guest = await searchable(GUEST);
    expect(guest.has(ids.shared)).toBe(false);
    expect(guest.has(ids.named)).toBe(true);
  });
});

describe('a role change leaves no row above the new rung (finding 4)', () => {
  test('demoting a member who holds a direct project:member row to guest removes the row: they are a guest', async () => {
    expect(await directProjectRoles(sole.account_id, DEMOTED)).toEqual({ [sole.project_id]: ['member'] });
    expect(await setRole(ownerKey, sole.account_id, DEMOTED, 'guest')).toBe(200);
    expect(await directProjectRoles(sole.account_id, DEMOTED)).toEqual({});
    expect(await userIsGuestIn(DEMOTED, sole.account_id, sole.project_id)).toBe(true);
    const rows = [...(await loadSessionAccessRows([ids.shared])).values()];
    expect((await maySeeSessions(DEMOTED, rows)).has(ids.shared)).toBe(false);
  });

  test('promoting the guest who holds a direct project:guest row to member removes the row: they are a member', async () => {
    await grantProjectRole(sole.account_id, sole.project_id, DEMOTED, 'guest');
    expect(await setRole(ownerKey, sole.account_id, DEMOTED, 'member')).toBe(200);
    expect(await directProjectRoles(sole.account_id, DEMOTED)).toEqual({});
    expect(await userIsGuestIn(DEMOTED, sole.account_id, sole.project_id)).toBe(false);
  });

  test('on a split_pending account, demotion to guest replaces each project:member row with project:guest; promotion reverses it', async () => {
    expect(await directProjectRoles(legacyA.account_id, LEGACY_DEMOTED)).toEqual({ [legacyA.project_id]: ['member'] });
    expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_DEMOTED, 'guest')).toBe(200);
    expect(await directProjectRoles(legacyA.account_id, LEGACY_DEMOTED)).toEqual({ [legacyA.project_id]: ['guest'] });
    expect(await userIsGuestIn(LEGACY_DEMOTED, legacyA.account_id, legacyA.project_id)).toBe(true);
    expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_DEMOTED, 'member')).toBe(200);
    expect(await directProjectRoles(legacyA.account_id, LEGACY_DEMOTED)).toEqual({ [legacyA.project_id]: ['member'] });
  });
});
