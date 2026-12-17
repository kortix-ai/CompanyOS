/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * a guest and "Can list" (Drive-style Access Plan, decisions AD82 and AD88).
 *
 * - A guest sees no name at "Can list". A Files listing leaves out the
 *   folders that the workspace's "Can list" rows show to everyone else, and
 *   reading a file in such a folder answers 404, never `list_only`.
 * - The same holds for every session a guest started: their agent's
 *   session, and one that another person reaches. The config tree lists
 *   nothing at "Can list" to them either (`loadConfigPrincipal`).
 * - AD83 (read through an agent) reaches a guest only through an agent
 *   that is shared with them by name.
 *
 * The Drive's top level is a stub (the fake serves config volumes only).
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId } = await import('./helpers/path-access-fixtures');
const { insertIntoView } = await import('./helpers/compat-views');
const { sql, eq } = await import('drizzle-orm');
const { accountMembers, projects, projectSessions } = await import('@kortix/db');
const { createAccountToken } = await import('../repositories/account-tokens');
const { actorForUser, tokenCredential } = await import('../iam/actor');
const { usableDriveAgents } = await import('../drives/agent-drives');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { upsertResourceGrant } = await import('../iam');
const assignments = await import('../iam/assignments');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { db } = await import('../shared/db');
const driveService = await import('../drives/service');
const volumes = await import('../drives/volumes');
const { seedListAccess } = await import('../projects/path-access-seed');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { loadConfigPrincipal } = await import('../iam/path-access');

const world = pathAccessSeedWorld('kortix-guest-list-');
const { fx, workspaceAt } = world;

/** The Drive's top level, as storage lists it: two ordinary folders and the folders that take no general access row. */
const STAMP = 1_765_000_000;
const TOP = ['/Sales', '/Research', '/Users', '/Project', '/Spaces', '/Agents', '/Bots', '/Channels', '/Company'].map((path) => ({ path, type: 'dir' as const, size: 4096, mtime: STAMP }));
const SALES = [{ path: '/Sales/plan.md', type: 'file' as const, size: 120, mtime: STAMP }];

const spies: Array<{ mockRestore(): void }> = [];
beforeAll(async () => {
  await world.setup('integration-guest-list-level');
  spies.push(spyOn(driveService, 'readDriveVolume').mockImplementation(async (_drive, op) => op({} as never)));
  spies.push(spyOn(volumes, 'listVolumeFiles').mockImplementation(async (_volume, path) => (path === '/Sales' ? SALES : TOP) as never));
});
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  await world.teardown();
});

/** Make `w` a workspace switched before AD82, then write the default "Can list" rows, as the one-time step does. */
async function withListRows(w: Workspace) {
  await db.execute(sql`
    delete from kortix.role_assignments ra using kortix.roles r
     where r.role_id = ra.role_id and r.key = 'folder-lister' and ra.scope_id::text = ${w.projectId}`);
  await db
    .update(projects)
    .set({ metadata: sql`jsonb_set(${projects.metadata}, '{path_access_seed}', (${projects.metadata} -> 'path_access_seed') - 'list')` })
    .where(eq(projects.projectId, w.projectId));
  await seedListAccess((await loadProjectRow(w.projectId))!);
  clearAuthorizeCaches();
}

/** A new guest of `w` (account role `guest`, project role `guest`, AD88) and a personal token of theirs. */
async function guestOf(w: Workspace): Promise<{ userId: string; bearer: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`guest-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'guest', isSuperAdmin: false });
  await assignments.assignRole(assignments.SYSTEM_ACTOR, w.accountId, { principal: { type: 'user', id: userId }, roleKey: 'guest', scope: { type: 'project', id: w.projectId }, source: 'seed' });
  clearAuthorizeCaches();
  return { userId, bearer: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-guest' })).secretKey };
}

/** Share agent `agent` with `userId` by name (agent-user), as the agent's share dialog does. */
async function shareAgent(w: Workspace, agent: string, userId: string) {
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: agent, principalType: 'member', principalId: userId, grantedBy: w.owner });
  clearAuthorizeCaches();
}

/** A session `s` that another person reaches (AD85): Files decides for it as the session, never as its person. */
async function reach(sessionId: string) {
  await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, sessionId));
}

describe('a guest and "Can list" (AD82, AD88)', () => {
  test('Files: a guest lists no name at "Can list", nor does a session they started; reading a listed file answers 404, never list_only', async () => {
    const w = await workspaceAt('seeded');
    const drive = await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await withListRows(w);
    const top = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${drive.driveId}/files?path=/`);
      expect(r.status).toBe(200);
      return (r.body.entries as Array<{ path: string; access: string }>).filter((e) => e.access === 'list').map((e) => e.path).sort();
    };
    // At "Can list" a folder lists its names; reading a file in it is what asks for access.
    const open = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${drive.driveId}/files/content?path=${encodeURIComponent('/Sales/plan.md')}`);
      return [r.status, (r.body?.code as string | undefined) ?? null];
    };
    // A member sees the names at "Can list" and is asked to request access (the control).
    const member = fx.as(w, (await personWithId(w, { actions: ['project.read'] }, 'lister')).bearer);
    expect(await top(member)).toEqual(expect.arrayContaining(['/Research', '/Sales']));
    expect(await open(member)).toEqual([403, 'list_only']);

    const guest = await guestOf(w);
    await shareAgent(w, 'writer', guest.userId);
    const own = await fx.agentSession(w, guest.userId, ['project.read', 'project.file.read'], 'writer');
    const reached = await fx.agentSession(w, guest.userId, ['project.read', 'project.file.read'], 'writer');
    await reach(reached.sessionId);
    for (const [who, as] of [
      ['guest', fx.as(w, guest.bearer)],
      ['own session', own.bearer],
      ['reached session', reached.bearer],
    ] as const) {
      expect([who, await top(as)]).toEqual([who, []]);
      expect([who, (await open(as))[0]]).toEqual([who, 404]);
    }
  });

  test('Config: the tree lists nothing at "Can list" to a guest, to their agent\'s session or to their session another person reaches; a member\'s lists /Config', async () => {
    const w = await workspaceAt('seeded');
    await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await withListRows(w);
    const listedFor = async (actor: Parameters<typeof loadConfigPrincipal>[0]) => (await loadConfigPrincipal(actor, w.projectId, { general: true })).listed ?? [];
    // An agent's session (it acts as its agent), or a session that acts for its person (a borrowed one) that another person reaches.
    const sessionActor = async (launcher: string, mint: 'agent' | 'borrowed') => {
      if (mint === 'agent') return (await (await fx.agentSession(w, launcher, ['project.read'], 'writer')).writer()).actor;
      const s = await fx.myKortixSession(w, launcher);
      await reach(s.sessionId);
      return { userId: launcher, accountId: w.accountId, credential: await tokenCredential(s.tokenId, w.accountId, s.sessionId), ctx: {} };
    };

    const member = await personWithId(w, { actions: ['project.read'] }, 'member');
    expect(await listedFor(await actorForUser(member.userId, w.accountId))).toContain('/Config');
    expect(await listedFor(await sessionActor(member.userId, 'agent'))).toContain('/Config');
    expect(await listedFor(await sessionActor(member.userId, 'borrowed'))).toContain('/Config');

    const guest = await guestOf(w);
    await shareAgent(w, 'writer', guest.userId);
    expect(await listedFor(await actorForUser(guest.userId, w.accountId))).toEqual([]);
    expect(await listedFor(await sessionActor(guest.userId, 'agent'))).toEqual([]);
    expect(await listedFor(await sessionActor(guest.userId, 'borrowed'))).toEqual([]);
  });

  test('AD83: a guest reads a folder through an agent only once that agent is shared with them by name', async () => {
    const w = await workspaceAt('seeded');
    const drive = await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await withListRows(w);
    const writerAgent = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'writer' });
    await driveService.setFolderGrant({ drive, path: '/Sales', principal: { type: 'agent', id: writerAgent }, level: 'read', grantedBy: w.owner });
    clearAuthorizeCaches();
    const sales = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${drive.driveId}/files?path=/`);
      expect(r.status).toBe(200);
      return (r.body.entries as Array<{ path: string; access: string }>).filter((e) => e.path === '/Sales').map((e) => e.access);
    };
    const guest = await guestOf(w);
    const asGuest = fx.as(w, guest.bearer);
    expect(await usableDriveAgents(await actorForUser(guest.userId, w.accountId), w.projectId, { person: true })).toEqual([]);
    expect(await sales(asGuest)).toEqual([]);
    await shareAgent(w, 'writer', guest.userId);
    expect(await usableDriveAgents(await actorForUser(guest.userId, w.accountId), w.projectId, { person: true })).toEqual(['writer']);
    expect(await sales(asGuest)).toEqual(['read']);
  });
});
