/**
 * Integration test (real Postgres, the real routes): a guest and the channels
 * (Drive-style Access Plan AD88; Strix review 7 of PR #14665).
 *
 * The guest role holds `project.session.start`, the gate of every `/spaces`
 * route. A guest sees only what is shared with them by name and creates
 * nothing, so:
 * - a guest lists, opens and reads the people of a channel only when it names
 *   them (a `project_space_members` row): never `#general` (every member, by
 *   no name) and never a public channel they were not added to;
 * - a guest creates no channel, joins none by themself and adds nobody;
 * - their own DMs with an agent stay theirs.
 *
 * Strix review 8: a guest changes no channel, also one they made while a
 * member: no rename, no tabs (by their token or a session filed in it), no
 * member removed, no link added or pinned, and (Strix review 9) no link
 * removed, also one they added while a member. They still leave a channel that
 * names them. (The Proactive edit rule refuses a guest too; its routes answer
 * 403 `feature_disabled` to everyone while `spaces_proactive` is withdrawn.)
 *
 * People: OWNER (account owner), MEMBER (member), GUEST (account guest). Every
 * fixture is synthetic (`example.test`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, projectSessions, projectSpaceLinks, projectSpaceMembers, projectSpaces, projects, sessionSandboxes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { clearAuthorizeCaches } from '../iam/authorize';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const GUEST = crypto.randomUUID();
const USERS = [OWNER, MEMBER, GUEST];
const OPEN = crypto.randomUUID(); // a public channel that names nobody but its creator
const NAMED = crypto.randomUUID(); // a public channel the owner added the guest to
const MADE = crypto.randomUUID(); // a public channel the guest made while a member; the member is in it
const GUEST_SESSION = crypto.randomUUID(); // a session the guest filed in MADE
const keys: Record<string, string> = {};
const minted: string[] = [];
let general = '';

async function mint(userId: string, sessionId?: string): Promise<string> {
  const t = await createAccountToken({ accountId: ACCOUNT, userId, projectId: PROJECT, sessionId, name: 'guest-channels-test', agentGrant: null as never });
  minted.push(t.tokenId);
  return t.secretKey;
}

async function req(method: string, path: string, secret: string, body?: unknown) {
  const res = await app.request(`/v1/projects/${PROJECT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

const channelIds = async (secret: string): Promise<string[]> => {
  const res = await req('GET', '/spaces', secret);
  expect(res.status).toBe(200);
  return res.body.spaces.map((s: any) => s.space_id);
};

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-guest-channels');
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'guest-channels' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'Synthetic workspace',
    repoUrl: 'https://example.test/guest-channels.git',
    metadata: { experimental: { channels: true } },
  });
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`guest-channels-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
    { userId: GUEST, accountId: ACCOUNT, accountRole: 'guest' as const, isSuperAdmin: false },
  ]);
  clearAuthorizeCaches();
  keys.owner = await mint(OWNER);
  keys.member = await mint(MEMBER);
  keys.guest = await mint(GUEST);
  // #general exists after the first list.
  general = (await req('GET', '/spaces', keys.member)).body.spaces.find((s: any) => s.is_default).space_id;
  await db.insert(projectSpaces).values([
    { spaceId: OPEN, accountId: ACCOUNT, projectId: PROJECT, kind: 'channel', slug: `open-${OPEN.slice(0, 6)}`, name: 'open', createdBy: MEMBER },
    { spaceId: NAMED, accountId: ACCOUNT, projectId: PROJECT, kind: 'channel', slug: `named-${NAMED.slice(0, 6)}`, name: 'named', createdBy: OWNER },
  ]);
  await db.insert(projectSpaceMembers).values([
    { spaceId: OPEN, userId: MEMBER, addedBy: MEMBER },
    { spaceId: NAMED, userId: OWNER, addedBy: OWNER },
    { spaceId: NAMED, userId: GUEST, addedBy: OWNER },
  ]);
  await db.insert(projectSpaces).values({ spaceId: MADE, accountId: ACCOUNT, projectId: PROJECT, kind: 'channel', slug: `made-${MADE.slice(0, 6)}`, name: 'made', createdBy: GUEST });
  await db.insert(projectSpaceMembers).values([
    { spaceId: MADE, userId: GUEST, addedBy: GUEST },
    { spaceId: MADE, userId: MEMBER, addedBy: GUEST },
  ]);
  await db.insert(projectSessions).values({ sessionId: GUEST_SESSION, accountId: ACCOUNT, projectId: PROJECT, branchName: GUEST_SESSION, createdBy: GUEST, spaceId: MADE, visibility: 'private' });
  // A session credential is valid only while its sandbox is live.
  await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: GUEST_SESSION, accountId: ACCOUNT, projectId: PROJECT, status: 'active' });
  keys.guestSession = await mint(GUEST, GUEST_SESSION);
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});

describe('a guest and the channels (AD88, Strix review 7)', () => {
  test('the member lists #general and every public channel; the guest lists only the channel that names them', async () => {
    const member = await channelIds(keys.member);
    expect(member).toEqual(expect.arrayContaining([general, OPEN, NAMED]));
    const guest = await channelIds(keys.guest);
    expect(guest).toContain(NAMED);
    expect(guest).not.toContain(general);
    expect(guest).not.toContain(OPEN);
  });

  test('the guest reads the people of the channel that names them, and of #general or an open channel nothing (404)', async () => {
    const named = await req('GET', `/spaces/${NAMED}/members`, keys.guest);
    expect(named.status).toBe(200);
    expect(named.body.members.map((m: any) => m.user_id).sort()).toEqual([OWNER, GUEST].sort());
    expect(named.body.can_add).toBe(false);
    expect((await req('GET', `/spaces/${general}/members`, keys.guest)).status).toBe(404);
    expect((await req('GET', `/spaces/${OPEN}/members`, keys.guest)).status).toBe(404);
    expect((await req('GET', `/spaces/${OPEN}/links`, keys.guest)).status).toBe(404);
  });

  test('the guest creates no channel (403) and nothing is made', async () => {
    const before = await db.select({ id: projectSpaces.spaceId }).from(projectSpaces).where(eq(projectSpaces.projectId, PROJECT));
    const res = await req('POST', '/spaces', keys.guest, { name: 'guest made' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('forbidden');
    const after = await db.select({ id: projectSpaces.spaceId }).from(projectSpaces).where(eq(projectSpaces.projectId, PROJECT));
    expect(after.length).toBe(before.length);
  });

  test('the guest joins no open channel by themself (404) and adds nobody to the channel that names them (403)', async () => {
    expect((await req('POST', `/spaces/${OPEN}/join`, keys.guest)).status).toBe(404);
    const joined = await db
      .select({ userId: projectSpaceMembers.userId })
      .from(projectSpaceMembers)
      .where(and(eq(projectSpaceMembers.spaceId, OPEN), eq(projectSpaceMembers.userId, GUEST)));
    expect(joined).toEqual([]);
    const add = await req('POST', `/spaces/${NAMED}/members`, keys.guest, { user_ids: [MEMBER] });
    expect(add.status).toBe(403);
    const added = await db
      .select({ userId: projectSpaceMembers.userId })
      .from(projectSpaceMembers)
      .where(and(eq(projectSpaceMembers.spaceId, NAMED), eq(projectSpaceMembers.userId, MEMBER)));
    expect(added).toEqual([]);
  });

  test('the member still creates a channel (201) and joins an open one (200)', async () => {
    expect((await req('POST', '/spaces', keys.member, { name: `member made ${OPEN.slice(0, 4)}` })).status).toBe(201);
    expect((await req('POST', `/spaces/${NAMED}/join`, keys.member)).status).toBe(200);
  });
});

describe('a guest changes no channel (AD88, Strix review 8)', () => {
  const made = async () => (await db.select().from(projectSpaces).where(eq(projectSpaces.spaceId, MADE)))[0]!;
  const inMade = async (userId: string) =>
    (await db.select().from(projectSpaceMembers).where(and(eq(projectSpaceMembers.spaceId, MADE), eq(projectSpaceMembers.userId, userId)))).length > 0;
  const TABS = { tabs: [{ id: 'notes', title: 'Notes', kind: 'file', ref: '/notes.md' }] };

  test('a channel the guest made while a member: can_edit false, no rename (403), no tabs (403, by their token or a session filed in it)', async () => {
    expect((await req('GET', '/spaces', keys.guest)).body.spaces.find((s: any) => s.space_id === MADE)?.can_edit).toBe(false);
    expect((await req('PATCH', `/spaces/${MADE}`, keys.guest, { name: 'renamed by guest' })).status).toBe(403);
    expect((await req('PUT', `/spaces/${MADE}/tabs`, keys.guest, TABS)).status).toBe(403);
    expect((await req('PUT', `/spaces/${MADE}/tabs`, keys.guestSession, TABS)).status).toBe(403);
    const row = await made();
    expect(row.name).toBe('made');
    expect(row.tabs ?? []).toEqual([]);
  });

  test('the guest removes nobody from it (403); the member stays', async () => {
    expect((await req('DELETE', `/spaces/${MADE}/members/${MEMBER}`, keys.guest)).status).toBe(403);
    expect(await inMade(MEMBER)).toBe(true);
  });

  test('links: the guest adds none (403) and pins none (403); the member adds one (201)', async () => {
    expect((await req('POST', `/spaces/${NAMED}/links`, keys.guest, { url: 'https://example.test/guest-link' })).status).toBe(403);
    const added = await req('POST', `/spaces/${MADE}/links`, keys.member, { url: 'https://example.test/member-link', title: 'Member link' });
    expect(added.status).toBe(201);
    const linkId = added.body.link_id ?? added.body.id;
    const pin = await req('PATCH', `/spaces/${MADE}/links/${linkId}`, keys.guest, { pinned: true });
    expect(pin.status).toBe(403);
    expect((await req('POST', `/spaces/${MADE}/links`, keys.guest, { url: 'https://example.test/member-link', title: 'Renamed by guest' })).status).toBe(403);
    const links = (await req('GET', `/spaces/${MADE}/links`, keys.member)).body.links as any[];
    const kept = links.find((link) => (link.link_id ?? link.id) === linkId);
    expect(kept?.title).toBe('Member link');
    expect(kept?.pinned).toBe(false);
  });

  test('Strix review 9: the guest removes no link, also one they added while a member (403); the link stays', async () => {
    const [own] = await db
      .insert(projectSpaceLinks)
      .values({ projectId: PROJECT, spaceId: MADE, url: 'https://example.test/added-as-member', title: 'Added as member', createdBy: GUEST, pinned: false })
      .returning({ linkId: projectSpaceLinks.linkId });
    const res = await req('DELETE', `/spaces/${MADE}/links/${own!.linkId}`, keys.guest);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('forbidden');
    expect((await db.select().from(projectSpaceLinks).where(eq(projectSpaceLinks.linkId, own!.linkId))).length).toBe(1);
  });

  test('the guest still leaves a channel that names them (200)', async () => {
    expect((await req('DELETE', `/spaces/${NAMED}/members/${GUEST}`, keys.guest)).status).toBe(200);
  });
});
