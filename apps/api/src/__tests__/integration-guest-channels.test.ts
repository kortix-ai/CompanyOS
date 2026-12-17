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
 * People: OWNER (account owner), MEMBER (member), GUEST (account guest). Every
 * fixture is synthetic (`example.test`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, projectSpaceMembers, projectSpaces, projects } from '@kortix/db';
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
const keys: Record<string, string> = {};
const minted: string[] = [];
let general = '';

async function mint(userId: string): Promise<string> {
  const t = await createAccountToken({ accountId: ACCOUNT, userId, projectId: PROJECT, name: 'guest-channels-test', agentGrant: null as never });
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
