/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`, git from a local bare repository): in view mode a history read
 * leaves out every changed file its caller may not read (owner decision M1,
 * Drive-style Access Plan A4.5). `GET /commits/:sha/diff` and
 * `GET /change-requests/:crId/diff` keep a file only where the caller's
 * level is read or above: IAM's real `project.file.read` answer (never an
 * assumed yes), the config write actions IAM grants and the config grants
 * that reach the caller. A file left out is absent from `files`, the counts
 * and the patch.
 *
 * Every read changes the same two files: `skills/notes/SKILL.md` (`/Skills`)
 * and `docs/open.md` (`/Config`). The reads: a config volume version's
 * diff, a git commit's diff, the diff of a change request between two git
 * branches, and of an open and a merged held config change.
 * - A project member (no `project.file.read`): no file, by name or content;
 *   a `path` that names one answers 404.
 * - The member with a writer grant on `/Skills`: the skill file alone.
 * - A person whose role writes skills (`project.skill.write`) without
 *   `project.file.read`: the skill file alone.
 * - The owner: every file.
 * - Flag off, and flag on but unseeded: the answers of today.
 *
 * Every id, name and file is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { heldScopeFixtures } = await import('./helpers/held-scope-fixtures');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, changeRequests, projectMembers, projectSessions, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { insertIntoView } = await import('./helpers/compat-views');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('view-history-read');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-history-' });
const { hold, ownerSaves } = heldScopeFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

const SKILL = 'skills/notes/SKILL.md';
const DOC = 'docs/open.md';
const skill = (n: number) => `---\nname: notes\ndescription: Synthetic notes skill.\n---\n# Notes v${n}\n`;
const V1_FILES = { [SKILL]: skill(1), [DOC]: 'open v1\n' };
const V2_FILES = { [SKILL]: skill(2), [DOC]: 'open v2\n' };

const SEED = { path_access_seed: { version: `vc_${'1'.padStart(26, '0')}`, at: '2026-12-11T00:00:00.000Z' } };
const VIEW = { experimental: { config_volume: true, path_access: true }, ...SEED };
const UNSEEDED = { experimental: { config_volume: true, path_access: true } };
const OFF = { experimental: { config_volume: true } };

type Read = 'volumeCommit' | 'gitCommit' | 'gitCr' | 'heldOpen' | 'heldMerged';
const READS: Read[] = ['volumeCommit', 'gitCommit', 'gitCr', 'heldOpen', 'heldMerged'];

let w: Awaited<ReturnType<typeof fx.workspace>>;
let member: { userId: string; token: string };
let skillWriter: { userId: string; bearer: { token: string } };
const paths = {} as Record<Read, string>;
const saved = { pathAccess: config.KORTIX_PATH_ACCESS };

const setMetadata = async (metadata: Record<string, unknown>) => {
  await db.update(projects).set({ metadata }).where(eq(projects.projectId, w.projectId));
  clearAuthorizeCaches();
};

/** A writer grant on `/Skills` to the member, as a share stores it; `false` removes it. */
async function skillsGrant(on: boolean) {
  await db.execute(sql`delete from kortix.role_assignments where account_id = ${w.accountId} and object_type = 'config' and principal_id = ${member.userId}`);
  if (on) {
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      select ${w.accountId}, 'user', ${member.userId}, r.role_id, 'project', ${w.projectId}, 'config', '/Skills', 'manual'
        from kortix.roles r where r.account_id is null and r.key = 'folder-writer'`);
  }
  clearAuthorizeCaches();
}

/**
 * `read` as `token`: its status, the files it names (a change request's `files`; a commit's, which answers a patch
 * alone, from the patch's `diff --git` lines), and its whole body as text.
 */
async function readAs(token: string, read: Read, query = '') {
  const res = await call(fx.as(w, token), 'GET', `${paths[read]}${query}`);
  const patch = typeof res.body.patch === 'string' ? res.body.patch : null;
  const files = Array.isArray(res.body.files)
    ? (res.body.files as Array<{ path: string }>).map((f) => f.path).sort()
    : patch === null
      ? null
      : [...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!).sort();
  return { status: res.status, files, text: JSON.stringify(res.body), body: res.body };
}

/** Each read as `token`: `[read, status, files]`. */
async function everyRead(token: string, reads: Read[] = READS) {
  const out: Array<[Read, number, string[] | null]> = [];
  for (const read of reads) {
    const r = await readAs(token, read);
    out.push([read, r.status, r.files]);
  }
  return out;
}

const both = (files: string[] | null) => READS.map((read) => [read, 200, files] as [Read, number, string[] | null]);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through KORTIX_DB_SUITE_WORKERS=1 bun tests/bin/db-suites.ts integration-view-history-read-http');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);

  w = await fx.workspace('on', {
    main: { 'kortix.yaml': ROSTER, ...V1_FILES },
    branches: { change: V2_FILES },
    volume: { 'kortix.yaml': ROSTER, ...V1_FILES },
  });

  // A project member: the built-in Member role, which holds `project.gitops.read` and no `project.file.read`.
  const memberId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${memberId}::uuid, ${`view-history-${memberId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId: memberId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: w.accountId, projectId: w.projectId, userId: memberId, projectRole: 'member' }]);
  member = { userId: memberId, token: (await createAccountToken({ accountId: w.accountId, userId: memberId, name: 'view-history-member' })).secretKey };
  // A person whose role writes skills, and neither reads files nor writes any other config path.
  const writer = await fx.personWithout(w, ['project.file.read', 'project.file.write', 'project.agent.write']);
  skillWriter = { userId: writer.userId, bearer: writer.bearer };

  // A config volume version: the owner saves both files.
  await ownerSaves(w, V2_FILES);
  paths.volumeCommit = `/v1/projects/${w.projectId}/commits/${fx.headOf(w)}/diff`;
  // A git commit: the tip of `change`.
  paths.gitCommit = `/v1/projects/${w.projectId}/commits/${fx.tipOf(w.bare, 'change')}/diff`;
  // A change request between two git branches the member opened.
  const [gitCr] = await db
    .insert(changeRequests)
    .values({ accountId: w.accountId, projectId: w.projectId, number: 1, title: 'Synthetic change', baseRef: 'main', headRef: 'change', createdBy: memberId })
    .returning({ crId: changeRequests.crId });
  paths.gitCr = fx.changeRequestsPath(w, `/${gitCr!.crId}/diff`);
  // Two held changes of an agent session; the member reads both as their own. The owner merges the second.
  const heldFiles = { [SKILL]: skill(3), [DOC]: 'open v3\n' };
  const open = await hold(w, w.owner, heldFiles);
  const merged = await hold(w, w.owner, { [SKILL]: skill(4), [DOC]: 'open v4\n' });
  expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${merged}/merge`), {})).status).toBe(200);
  // The member started the agent session: they open its session and read its requests.
  for (const crId of [open, merged]) {
    const [row] = await db.update(changeRequests).set({ createdBy: memberId }).where(eq(changeRequests.crId, crId)).returning({ sessionId: changeRequests.originSessionId });
    await db.update(projectSessions).set({ createdBy: memberId }).where(eq(projectSessions.sessionId, row!.sessionId!));
  }
  paths.heldOpen = fx.changeRequestsPath(w, `/${open}/diff`);
  paths.heldMerged = fx.changeRequestsPath(w, `/${merged}/diff`);
});

afterAll(() => {
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

describe('view mode: a history read keeps only the files its caller may read', () => {
  test('a project member (no project.file.read) gets neither file by name or content from any of the five reads', async () => {
    await setMetadata(VIEW);
    await skillsGrant(false);
    expect(await everyRead(member.token)).toEqual(both([]));
    for (const read of READS) {
      const { text, body } = await readAs(member.token, read);
      expect([read, text.includes('notes'), text.includes('open.md'), text.includes('open v')]).toEqual([read, false, false, false]);
      expect([read, body.files_changed ?? 0, body.additions ?? 0, body.deletions ?? 0]).toEqual([read, 0, 0, 0]);
    }
  });

  test('a commit diff whose `path` names a file the member may not read: 404, as for a missing file', async () => {
    await setMetadata(VIEW);
    await skillsGrant(false);
    for (const read of ['volumeCommit', 'gitCommit'] as const) {
      for (const path of [SKILL, DOC]) {
        expect([read, path, (await readAs(member.token, read, `?path=${encodeURIComponent(path)}`)).status]).toEqual([read, path, 404]);
      }
    }
    expect((await readAs(w.token, 'volumeCommit', `?path=${encodeURIComponent(SKILL)}`)).status).toBe(200);
  });

  test('a writer grant on /Skills opens the skill file in every read, never docs/open.md', async () => {
    await setMetadata(VIEW);
    await skillsGrant(true);
    try {
      expect(await everyRead(member.token)).toEqual(both([SKILL]));
      const { text } = await readAs(member.token, 'heldOpen');
      expect([text.includes('Notes v3'), text.includes('open v3')]).toEqual([true, false]);
    } finally {
      await skillsGrant(false);
    }
  });

  test('a role that writes skills without project.file.read reads the skill file of a commit, never docs/open.md', async () => {
    await setMetadata(VIEW);
    expect(await everyRead(skillWriter.bearer.token, ['volumeCommit', 'gitCommit'])).toEqual([
      ['volumeCommit', 200, [SKILL]],
      ['gitCommit', 200, [SKILL]],
    ]);
  });

  test('the owner gets both files from every read', async () => {
    await setMetadata(VIEW);
    expect(await everyRead(w.token)).toEqual(both([DOC, SKILL]));
  });
});

describe('flag off, and flag on but unseeded: the answers of today', () => {
  test('the member gets both files from every read, and a `path` that names one', async () => {
    await skillsGrant(false);
    for (const metadata of [OFF, UNSEEDED]) {
      await setMetadata(metadata);
      expect(await everyRead(member.token)).toEqual(both([DOC, SKILL]));
      expect((await readAs(member.token, 'volumeCommit', `?path=${encodeURIComponent(SKILL)}`)).status).toBe(200);
    }
  });
});
