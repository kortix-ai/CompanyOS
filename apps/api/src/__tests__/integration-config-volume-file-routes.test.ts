/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream, Platinum faked at `fetch`): the file routes on a workspace served
 * from its config volume (Config Volume Plan P3.8).
 *
 * The workspace's volume holds two versions (V1, V2: `agents/writer.md`
 * changed, `agents/editor.md` added); its git upstream holds other content,
 * so every answer names the store it came from.
 * - Flag on: `files` (one level, paged, and recursive), `files/content`,
 *   `files/raw`, `files/search`, `files/history`, `commits`, `commits/:sha`,
 *   `commits/:sha/diff` and `version-diff` answer git's shapes from the
 *   volume, with version ids where git has commit shas. A `files` entry
 *   carries git's fields only: no `mode`, no size the listing does not name.
 * - A git sha `ref` still reads git; a branch name means the volume head.
 * - A path that is not on the volume answers as a missing path.
 * - `PUT files/content` answers 409 `served_from_config_volume`.
 * - Flag off: every route answers from git as before, a write commits, and a
 *   volume version id still reads the volume.
 * - Access and isolation: a member scoped out of an agent never sees its file
 *   in a folder list, the recursive list or a search; another workspace's
 *   version ids (the fixtures reuse V1 on purpose) and path index rows never
 *   reach this workspace; a version id on a workspace with no config volume is
 *   a missing ref; a folder page cursor keeps the version its first page read.
 * - Diffs: a listing never decides what is read (the fake lists every file
 *   with one time, and a change can keep the size). A version's diff reads
 *   the paths the path index recorded for it, else every file; `version-diff`
 *   reads the union of the recorded paths of the versions between the two
 *   when each has rows, else every file. Over the 64 MiB bound nothing is read.
 * - Bounds: a content search reads at most `SEARCH_MAX_BYTES` and skips a file
 *   with no listed size.
 * - Storage down, a file index still building, a read past its deadline, or
 *   the volume gone answers 503 `config_volume_unavailable`; a name Platinum's
 *   path rule refuses is a missing file, as on git.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, configVolumes, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { upsertResourceGrant, deleteResourceGrant } = await import('../iam/resource-grants');
const { encodeDirectoryCursor } = await import('../projects/git/files');
const { SEARCH_MAX_BYTES } = await import('../projects/lib/config-volume-files');
const { DIFF_BLOB_FETCH_MAX_BYTES } = await import('../projects/git/commits');
const { setConfigReadDeadlineTimer } = await import('../projects/config-source/volume');
const { logger } = await import('../lib/logger');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const V1 = V(1);
const V2 = V(2);
const MANIFEST = 'default_agent: writer\nagents:\n  writer:\n    prompt_file: agents/writer.md\n';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
const V1_FILES = { 'kortix.yaml': MANIFEST, 'agents/writer.md': 'You write.\n', 'skills/notes/SKILL.md': '# Notes\n', 'logo.png': PNG };
const V2_FILES = { ...V1_FILES, 'agents/writer.md': 'You write well.\nAlways.\n', 'agents/editor.md': 'You edit.\n' };
const GIT_FILES = { 'kortix.yaml': MANIFEST, 'agents/writer.md': 'From git.\n', 'memory/notes.md': 'remember\n' };

// The other workspace: its first version id is V1 too (ids are per volume). Its
// tree is over the diff bound: 65 files of 1 MiB (one shared buffer), each
// starting with a line `needle`. V3 and V4 change `agents/a.md` (same size);
// V5 adds a file the listing names no size for.
const MIB = 1024 * 1024;
const BIG = new Uint8Array(Buffer.concat([Buffer.from('needle\n'), Buffer.alloc(MIB - 7, 'x')]));
const BIG_NAMES = Array.from({ length: 65 }, (_, i) => `big/f-${String(i).padStart(2, '0')}.txt`);
const B1 = { 'kortix.yaml': MANIFEST, 'agents/a.md': 'A.\n', ...Object.fromEntries(BIG_NAMES.map((n) => [n, BIG])) };
const B3 = { ...B1, 'agents/a.md': 'B.\n' };
const B4 = { ...B3, 'agents/a.md': 'C.\n' };
const B5 = { ...B4, 'zz/unsized.txt': 'needle\n' };

// The diff rule's workspace: one small change per version. `same.md` changes
// twice and keeps its size (and the fake lists every file with one time), so
// only its bytes tell. V2 to V4 have path index rows; V5 has none here (the
// other workspace's row for its own V5 must never count).
const D1 = { 'kortix.yaml': MANIFEST, 'a.md': 'a1\n', 'b.md': 'b1\n', 'c.md': 'c1\n', 'same.md': 'one\n' };
const D2 = { ...D1, 'same.md': 'two\n' };
const D3 = { ...D2, 'a.md': 'a2\n' };
const D4 = { ...D3, 'b.md': 'b2\n' };
const D5 = { ...D4, 'same.md': 'six\n' };
/** Every file of the diff workspace, read on both sides: what a diff with no index rows reads. */
const EVERY_D_FILE_TWICE = Object.keys(D1).flatMap((p) => [p, p]).sort();

const fake = fakePlatinum();
const upstream = createLocalGitUpstream('config-volume-file-routes', GIT_FILES);
const OWNER = crypto.randomUUID();
let projectId = '';
let secret = '';
let gitSha = '';
let memberSecret = '';
let other = { projectId: '', secret: '' };
let diffSpace = { projectId: '', secret: '' };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-file-routes');
  fake.install();
  const w = await workspaceWithVolume(fake, 'config-volume-file-routes', { [V1]: V1_FILES, [V2]: V2_FILES });
  projectId = w.projectId;
  const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
  await db.update(projects).set({ repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml' }).where(eq(projects.projectId, projectId));
  await setFlag(true);
  await insertIntoView(db, accountMembers, [{ userId: OWNER, accountId: row!.accountId, accountRole: 'owner', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: row!.accountId, projectId, userId: OWNER, projectRole: 'manager' }]);
  secret = (await createAccountToken({ accountId: row!.accountId, userId: OWNER, projectId, name: 'config-volume-file-routes', agentGrant: null as any })).secretKey;
  // The path index: who made each version and why (Platinum stores neither yet).
  await recordVersionPaths(projectId, V1, Object.keys(V1_FILES), { kind: 'system', id: 'import', label: 'Import' }, 'Import from git abc\n\nThe first import.', new Date('2026-01-01T00:01:00Z'));
  await recordVersionPaths(projectId, V2, ['agents/writer.md', 'agents/editor.md'], { kind: 'person', id: OWNER, label: 'Example Person' }, 'Sharpen the writer', new Date('2026-01-01T00:02:00Z'));
  gitSha = execFileSync('git', ['rev-parse', 'main'], { cwd: upstream.repoUrl }).toString().trim();
  // A member (not an owner): per-agent grants scope what they see.
  const member = crypto.randomUUID();
  await insertIntoView(db, accountMembers, [{ userId: member, accountId: row!.accountId, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: row!.accountId, projectId, userId: member, projectRole: 'manager' }]);
  memberSecret = (await createAccountToken({ accountId: row!.accountId, userId: member, projectId, name: 'config-volume-file-routes-member', agentGrant: null as any })).secretKey;

  const o = await workspaceWithVolume(fake, 'config-volume-file-routes-other', { [V1]: B1, [V(3)]: B3, [V(4)]: B4, [V(5)]: B5 });
  fake.unsized.add('zz/unsized.txt');
  const [orow] = await db.select().from(projects).where(eq(projects.projectId, o.projectId));
  await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, o.projectId));
  const otherOwner = crypto.randomUUID();
  await insertIntoView(db, accountMembers, [{ userId: otherOwner, accountId: orow!.accountId, accountRole: 'owner', isSuperAdmin: false }]);
  other = {
    projectId: o.projectId,
    secret: (await createAccountToken({ accountId: orow!.accountId, userId: otherOwner, projectId: o.projectId, name: 'config-volume-file-routes-other', agentGrant: null as any })).secretKey,
  };
  // Its path index: V1 touches `agents/` (sorting before this workspace's rows), V3 changed `agents/a.md`; V4 has no row.
  await recordVersionPaths(o.projectId, V1, Object.keys(B1), { kind: 'system', id: 'import', label: 'Other import' }, 'Other import', new Date('2026-01-01T00:05:00Z'));
  await recordVersionPaths(o.projectId, V(3), ['agents/a.md'], { kind: 'system', id: 'other', label: 'Other person' }, 'Other change', new Date('2026-01-01T00:06:00Z'));
  await recordVersionPaths(o.projectId, V(5), ['zz/unsized.txt'], { kind: 'system', id: 'other', label: 'Other person' }, 'Other add', new Date('2026-01-01T00:07:00Z'));

  const d = await workspaceWithVolume(fake, 'config-volume-file-routes-diff', { [V1]: D1, [V2]: D2, [V(3)]: D3, [V(4)]: D4, [V(5)]: D5 });
  const [drow] = await db.select().from(projects).where(eq(projects.projectId, d.projectId));
  await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, d.projectId));
  const diffOwner = crypto.randomUUID();
  await insertIntoView(db, accountMembers, [{ userId: diffOwner, accountId: drow!.accountId, accountRole: 'owner', isSuperAdmin: false }]);
  diffSpace = {
    projectId: d.projectId,
    secret: (await createAccountToken({ accountId: drow!.accountId, userId: diffOwner, projectId: d.projectId, name: 'config-volume-file-routes-diff', agentGrant: null as any })).secretKey,
  };
  const person = { kind: 'person' as const, id: diffOwner, label: 'Example Person' };
  await recordVersionPaths(d.projectId, V1, Object.keys(D1), person, 'First', new Date('2026-01-01T00:01:00Z'));
  await recordVersionPaths(d.projectId, V2, ['same.md'], person, 'Same size', new Date('2026-01-01T00:02:00Z'));
  await recordVersionPaths(d.projectId, V(3), ['a.md'], person, 'Change a', new Date('2026-01-01T00:03:00Z'));
  await recordVersionPaths(d.projectId, V(4), ['b.md'], person, 'Change b', new Date('2026-01-01T00:04:00Z'));
});

afterAll(async () => {
  fake.uninstall();
  for (const id of [projectId, other.projectId, diffSpace.projectId].filter(Boolean)) {
    await db.execute(sql`delete from kortix.account_tokens where project_id = ${id}`);
    await db.delete(projects).where(eq(projects.projectId, id));
  }
  upstream.remove();
});

async function setFlag(on: boolean) {
  await db.update(projects).set({ metadata: { experimental: { config_volume: on } } }).where(eq(projects.projectId, projectId));
}

const callAs = (token: string, project: string, path: string, init: RequestInit = {}) =>
  app.request(`/v1/projects/${project}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers } });
const call = (path: string, init: RequestInit = {}) => callAs(secret, projectId, path, init);
const jsonOf = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const getJson = async (path: string) => jsonOf(await call(path));
const asMember = async (path: string) => jsonOf(await callAs(memberSecret, projectId, path));
const asOther = async (path: string) => jsonOf(await callAs(other.secret, other.projectId, path));
const asDiff = async (path: string) => jsonOf(await callAs(diffSpace.secret, diffSpace.projectId, path));
const paths = (entries: Array<{ path: string }>) => entries.map((e) => e.path);
/** The files the fake served content of since `from` (an index into `fake.reads`). */
const contentReads = (from: number) => fake.reads.slice(from).filter((r) => r.route === 'content').map((r) => r.path.replace(/^\//, ''));
const blobId = (text: string | Uint8Array) => {
  const bytes = Buffer.from(text);
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

describe('file routes on a workspace served from its config volume', () => {
  test('files: one folder level with sizes and paging, and the recursive list, from the volume head or a version', async () => {
    const root = await getJson('/files?depth=1');
    expect(root).toEqual({
      status: 200,
      body: {
        entries: [
          { path: 'agents', type: 'directory' },
          { path: 'kortix.yaml', type: 'file', size: Buffer.byteLength(MANIFEST) },
          { path: 'logo.png', type: 'file', size: PNG.byteLength },
          { path: 'skills', type: 'directory' },
        ],
        truncated: false,
        next_cursor: null,
      },
    });
    const first = await getJson('/files?depth=1&limit=2');
    expect(first.body.entries.map((e: { path: string }) => e.path)).toEqual(['agents', 'kortix.yaml']);
    expect(first.body.truncated).toBe(true);
    const second = await getJson(`/files?depth=1&limit=2&cursor=${first.body.next_cursor}`);
    expect(second.body).toMatchObject({ entries: [{ path: 'logo.png' }, { path: 'skills' }], truncated: false, next_cursor: null });

    expect((await getJson(`/files?depth=1&path=agents&ref=${V1}`)).body.entries).toEqual([{ path: 'agents/writer.md', type: 'file', size: 11 }]);
    expect((await getJson('/files?depth=1&path=agents')).body.entries.map((e: { path: string }) => e.path)).toEqual(['agents/editor.md', 'agents/writer.md']);

    const all = await getJson('/files');
    expect(all.status).toBe(200);
    expect(all.body).toEqual(
      ['agents/editor.md', 'agents/writer.md', 'kortix.yaml', 'logo.png', 'skills/notes/SKILL.md'].map((path) => ({
        path,
        type: 'file',
        size: Buffer.byteLength((V2_FILES as Record<string, string | Uint8Array>)[path] as string),
      })),
    );
    expect((await getJson(`/files?path=agents&ref=${V1}`)).body.map((e: { path: string }) => e.path)).toEqual(['agents/writer.md']);
  });

  test('the files answers carry the fields git answers carry: no mode, and no size a listing does not name', async () => {
    /** The field names of each entry type, as `type: name name`. */
    const fields = (entries: Array<Record<string, unknown>>) => [...new Set(entries.map((e) => `${e.type}: ${Object.keys(e).sort().join(' ')}`))].sort();
    // The listing names permission bits for two files, as Platinum's does; git's answers carry none.
    fake.modes.set('kortix.yaml', 0o644);
    fake.modes.set('agents/writer.md', 0o755);
    try {
      const gitAll = await getJson(`/files?ref=${gitSha}`);
      const volumeAll = await getJson('/files');
      expect(fields(gitAll.body)).toEqual(['file: path size type']);
      expect(fields(volumeAll.body)).toEqual(fields(gitAll.body));
      expect(paths(volumeAll.body)).toContain('agents/writer.md');
      const gitLevel = await getJson(`/files?depth=1&ref=${gitSha}`);
      const volumeLevel = await getJson('/files?depth=1');
      expect(fields(gitLevel.body.entries)).toEqual(['directory: path type', 'file: path size type']);
      expect(fields(volumeLevel.body.entries)).toEqual(fields(gitLevel.body.entries));
      expect(fields((await getJson('/files?depth=1&path=agents')).body.entries)).toEqual(['file: path size type']);
    } finally {
      fake.modes.delete('kortix.yaml');
      fake.modes.delete('agents/writer.md');
    }
    // git leaves out the size of a blob its store does not hold; the volume leaves out a size its listing does not name.
    const unsized = await asOther('/files?depth=1&path=zz');
    expect(paths(unsized.body.entries)).toEqual(['zz/unsized.txt']);
    expect(fields(unsized.body.entries)).toEqual(['file: path type']);
  });

  test('content and raw: a file read at version 1 and version 2 differs as saved; a branch name reads the head', async () => {
    const at1 = await getJson(`/files/content?path=agents/writer.md&ref=${V1}`);
    expect(at1).toEqual({ status: 200, body: { path: 'agents/writer.md', ref: V1, content: 'You write.\n', revision: blobId('You write.\n') } });
    const at2 = await getJson(`/files/content?path=agents/writer.md&ref=${V2}`);
    expect(at2.body.content).toBe('You write well.\nAlways.\n');
    expect((await getJson('/files/content?path=agents/writer.md')).body).toMatchObject({ ref: 'main', content: 'You write well.\nAlways.\n' });
    expect((await getJson('/files/content?path=agents/writer.md&ref=main')).body.content).toBe('You write well.\nAlways.\n');
    expect(await getJson(`/files/content?path=agents/editor.md&ref=${V1}`)).toEqual({ status: 404, body: { error: 'File not found' } });

    const raw = await call('/files/raw?path=logo.png');
    expect(raw.status).toBe(200);
    expect(new Uint8Array(await raw.arrayBuffer())).toEqual(PNG);
  });

  test('a path that is not on the volume answers as a missing path; an unknown version as a missing ref', async () => {
    expect(await getJson('/files/content?path=memory/notes.md')).toEqual({ status: 404, body: { error: 'File not found' } });
    expect((await call('/files/raw?path=memory/notes.md')).status).toBe(404);
    expect(await getJson(`/files/content?path=kortix.yaml&ref=${V(9)}`)).toEqual({ status: 404, body: { error: 'ref not found' } });
  });

  test('a git sha still reads git', async () => {
    expect((await getJson(`/files/content?path=agents/writer.md&ref=${gitSha}`)).body.content).toBe('From git.\n');
    expect((await getJson(`/files/content?path=memory/notes.md&ref=${gitSha}`)).body.content).toBe('remember\n');
    const commits = await getJson(`/commits?ref=${gitSha}`);
    expect(commits.body.commits.map((c: { hash: string }) => c.hash)).toEqual([gitSha]);
  });

  test('search: file names and content, with the git route\'s matching rule', async () => {
    expect((await getJson('/files/search?q=WRITER')).body).toEqual({ query: 'WRITER', ref: 'main', content_search: false, results: [{ path: 'agents/writer.md' }] });
    expect((await getJson('/files/search?q=WELL&content=1')).body.results).toEqual([{ path: 'agents/writer.md', line_number: 1, line_text: 'You write well.' }]);
    expect((await getJson(`/files/search?q=WELL&content=1&ref=${V1}`)).body.results).toEqual([]);
    // The binary file is skipped, not matched on its bytes.
    expect((await getJson('/files/search?q=PNG&content=1')).body.results).toEqual([]);
  });

  test('history and commits: the path index gives author and message; a version ref lists what came before it', async () => {
    const history = await getJson('/files/history?path=agents/writer.md');
    expect(history.status).toBe(200);
    expect(history.body).toMatchObject({ path: 'agents/writer.md', ref: 'main', hasMore: false });
    expect(history.body.commits).toEqual([
      expect.objectContaining({ hash: V2, short_hash: `vc_${V2.slice(-7)}`, author_name: 'Example Person', subject: 'Sharpen the writer', body: '', committed_at: '2026-01-01T00:02:00.000Z' }),
      expect.objectContaining({ hash: V1, author_name: 'Import', subject: 'Import from git abc', body: 'The first import.' }),
    ]);
    expect((await getJson(`/files/history?path=agents/writer.md&ref=${V1}`)).body.commits.map((c: { hash: string }) => c.hash)).toEqual([V1]);
    expect((await getJson('/files/history?path=agents/editor.md')).body.commits.map((c: { hash: string }) => c.hash)).toEqual([V2]);
    // A folder: every version that changed a file under it.
    expect((await getJson('/commits?path=agents')).body.commits.map((c: { hash: string }) => c.hash)).toEqual([V2, V1]);

    const commits = await getJson('/commits');
    expect(commits.body).toMatchObject({ ref: 'main', path: null, hasMore: false });
    expect(commits.body.commits.map((c: { hash: string; author_name: string }) => [c.hash, c.author_name])).toEqual([[V2, 'Example Person'], [V1, 'Import']]);
    expect((await getJson('/commits?limit=1')).body).toMatchObject({ commits: [{ hash: V2 }], hasMore: true });
    expect((await getJson('/commits?limit=1&skip=1')).body).toMatchObject({ commits: [{ hash: V1 }], hasMore: false });
    expect((await getJson(`/commits?ref=${V1}`)).body.commits.map((c: { hash: string }) => c.hash)).toEqual([V1]);
  });

  test('commit detail, diff and version-diff compare the two versions in git\'s formats', async () => {
    const detail = await getJson(`/commits/${V2}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ hash: V2, parents: [V1], author_name: 'Example Person', subject: 'Sharpen the writer' });
    expect(detail.body.files).toEqual([
      { path: 'agents/editor.md', old_path: null, status: 'added', additions: 1, deletions: 0 },
      { path: 'agents/writer.md', old_path: null, status: 'modified', additions: 2, deletions: 1 },
    ]);

    const diff = await getJson(`/commits/${V2}/diff?path=agents/writer.md`);
    expect(diff).toEqual({
      status: 200,
      body: {
        path: 'agents/writer.md',
        hash: V2,
        parent: V1,
        patch: [
          V2,
          'diff --git a/agents/writer.md b/agents/writer.md',
          `index ${blobId('You write.\n').slice(0, 7)}..${blobId('You write well.\nAlways.\n').slice(0, 7)} 100644`,
          '--- a/agents/writer.md',
          '+++ b/agents/writer.md',
          '@@ -1 +1,2 @@',
          '-You write.',
          '+You write well.',
          '+Always.',
          '',
        ].join('\n'),
      },
    });
    const first = await getJson(`/commits/${V1}/diff`);
    expect(first.body.parent).toBeNull();
    expect(first.body.patch).toContain('diff --git a/logo.png b/logo.png\nnew file mode 100644\n');
    expect(first.body.patch).toContain('Binary files /dev/null and b/logo.png differ');
    expect((await getJson(`/commits/${V(9)}/diff`)).status).toBe(404);

    expect((await getJson(`/version-diff?from=${V2}&into=${V1}`)).body).toEqual({
      from: V2,
      into: V1,
      from_sha: V2,
      into_sha: V1,
      merge_base: null,
      files_changed: 2,
      additions: 3,
      deletions: 1,
      is_up_to_date: false,
      is_same_ref: false,
    });
    // A session branch on a served workspace is the head: nothing to compare.
    expect((await getJson(`/version-diff?from=${crypto.randomUUID()}&into=main`)).body).toMatchObject({ from_sha: V2, into_sha: V2, files_changed: 0, is_up_to_date: true });
    expect((await getJson(`/version-diff?from=${V2}&into=${gitSha}`)).status).toBe(400);
  });

  test('a write answers 409 served_from_config_volume and commits nothing', async () => {
    const res = await call('/files/content', {
      method: 'PUT',
      body: JSON.stringify({ path: 'agents/writer.md', ref: 'main', content: 'Changed.\n', expected_revision: blobId('From git.\n') }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('served_from_config_volume');
    expect(execFileSync('git', ['rev-parse', 'main'], { cwd: upstream.repoUrl }).toString().trim()).toBe(gitSha);
  });

  test('flag off: every route answers from git as before, a write commits, and a version id still reads the volume', async () => {
    await setFlag(false);
    try {
      expect((await getJson('/files/content?path=agents/writer.md')).body.content).toBe('From git.\n');
      expect((await getJson('/files/content?path=memory/notes.md')).body.content).toBe('remember\n');
      expect((await getJson('/files')).body.map((e: { path: string }) => e.path)).toEqual(['README.md', 'agents/writer.md', 'kortix.yaml', 'memory/notes.md']);
      expect((await getJson('/files/history?path=agents/writer.md')).body.commits.map((c: { hash: string }) => c.hash)).toEqual([gitSha]);
      expect((await getJson('/commits')).body.commits.map((c: { hash: string }) => c.hash)).toEqual([gitSha]);
      expect((await getJson(`/files/content?path=agents/writer.md&ref=${V1}`)).body.content).toBe('You write.\n');

      const res = await call('/files/content', {
        method: 'PUT',
        body: JSON.stringify({ path: 'agents/writer.md', ref: 'main', content: 'Changed.\n', expected_revision: blobId('From git.\n') }),
      });
      expect(res.status).toBe(200);
      const { commit_sha } = (await res.json()) as { commit_sha: string };
      expect(execFileSync('git', ['rev-parse', 'main'], { cwd: upstream.repoUrl }).toString().trim()).toBe(commit_sha);
    } finally {
      await setFlag(true);
    }
  });

  test('a member scoped out of an agent never sees its file in a folder list, the recursive list or a search', async () => {
    const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
    // `writer` is granted to the owner only: the member is scoped out of agents/writer.md.
    const { grantId } = await upsertResourceGrant({ accountId: row!.accountId, projectId, resourceType: 'agent', resourceId: 'writer', principalType: 'member', principalId: OWNER, grantedBy: OWNER });
    try {
      expect(paths((await asMember('/files?depth=1&path=agents')).body.entries)).toEqual(['agents/editor.md']);
      expect(paths((await asMember('/files?depth=1&path=agents&limit=1')).body.entries)).toEqual(['agents/editor.md']);
      expect(paths((await asMember('/files')).body)).toEqual(['agents/editor.md', 'kortix.yaml', 'logo.png', 'skills/notes/SKILL.md']);
      expect((await asMember('/files/search?q=writer')).body.results).toEqual([]);
      expect((await asMember('/files/search?q=WELL&content=1')).body.results).toEqual([]);
      expect((await asMember('/files/content?path=agents/writer.md')).status).toBe(404);
      // The owner still sees it.
      expect((await getJson('/files/search?q=WELL&content=1')).body.results).toHaveLength(1);
    } finally {
      await deleteResourceGrant(grantId, projectId, row!.accountId);
    }
  });

  test("another workspace's version ids and path index rows never reach this workspace, though both use V1", async () => {
    // V1 is this workspace's own version: it reads this volume.
    expect((await getJson(`/files/content?path=agents/writer.md&ref=${V1}`)).body.content).toBe('You write.\n');
    expect((await getJson(`/files/content?path=agents/a.md&ref=${V1}`)).status).toBe(404);
    // V3 exists only on the other volume.
    const V3 = V(3);
    expect(await getJson(`/files/content?path=agents/a.md&ref=${V3}`)).toEqual({ status: 404, body: { error: 'ref not found' } });
    expect((await call(`/files/raw?path=agents/a.md&ref=${V3}`)).status).toBe(404);
    expect((await getJson(`/files/history?path=agents/a.md&ref=${V3}`)).status).toBe(404);
    expect((await getJson(`/commits?ref=${V3}`)).status).toBe(404);
    expect((await getJson(`/commits/${V3}`)).status).toBe(404);
    expect((await getJson(`/commits/${V3}/diff`)).status).toBe(404);
    expect((await getJson(`/version-diff?from=${V3}&into=${V1}`)).status).toBe(404);
    expect((await getJson(`/version-diff?from=${V1}&into=${V3}`)).status).toBe(404);
    // The other workspace's rows (at V1 and V3, under agents/) never join this history.
    expect((await getJson('/commits?path=agents')).body.commits.map((c: { hash: string; author_name: string }) => [c.hash, c.author_name])).toEqual([[V2, 'Example Person'], [V1, 'Import']]);
    expect((await getJson('/files/history?path=agents/a.md')).body.commits).toEqual([]);
    expect((await getJson('/commits')).body.commits.map((c: { author_name: string }) => c.author_name)).toEqual(['Example Person', 'Import']);
    // And the other way round.
    expect((await asOther(`/files/content?path=agents/writer.md&ref=${V2}`)).status).toBe(404);
    expect((await asOther('/commits?path=agents')).body.commits.map((c: { hash: string; author_name: string }) => [c.hash, c.author_name])).toEqual([[V(3), 'Other person'], [V1, 'Other import']]);
  });

  test('a version id on a workspace with no config volume head answers as a missing ref', async () => {
    await db.update(configVolumes).set({ headVersionId: null }).where(eq(configVolumes.projectId, projectId));
    try {
      expect(await getJson(`/files/content?path=agents/writer.md&ref=${V1}`)).toEqual({ status: 404, body: { error: 'ref not found' } });
      expect((await call(`/files/raw?path=agents/writer.md&ref=${V1}`)).status).toBe(404);
      expect((await getJson(`/files/history?path=agents/writer.md&ref=${V1}`)).status).toBe(404);
      expect((await getJson(`/commits?ref=${V1}`)).status).toBe(404);
      expect((await getJson(`/commits/${V1}`)).status).toBe(404);
      expect((await getJson(`/commits/${V1}/diff`)).status).toBe(404);
      expect((await getJson(`/version-diff?from=${V1}&into=${V2}`)).status).toBe(404);
      // No ref: the workspace is not served from a volume, so it reads git.
      expect((await getJson('/files/content?path=memory/notes.md')).body.content).toBe('remember\n');
    } finally {
      await db.update(configVolumes).set({ headVersionId: V2 }).where(eq(configVolumes.projectId, projectId));
    }
  });

  test('a folder page cursor keeps reading the version its first page read, after the head moved', async () => {
    // A cursor a first page at V1 handed out (V1's `agents/` holds writer.md only); the head is V2 now.
    const cursor = encodeDirectoryCursor(V1, 'agents', 'agents/a');
    expect((await getJson(`/files?depth=1&path=agents&limit=10&cursor=${cursor}`)).body).toEqual({
      entries: [{ path: 'agents/writer.md', type: 'file', size: 11 }],
      truncated: false,
      next_cursor: null,
    });
  });

  test('a content search reads at most SEARCH_MAX_BYTES and skips a file with no listed size, counting both', async () => {
    const info = spyOn(logger, 'info');
    try {
      const from = fake.reads.length;
      const res = await asOther('/files/search?q=needle&content=1');
      expect(res.status).toBe(200);
      const read = contentReads(from);
      const sizeOf = (p: string) => (p.startsWith('big/') ? MIB : Buffer.byteLength((B5 as Record<string, string | Uint8Array>)[p] as string));
      expect(read.reduce((n, p) => n + sizeOf(p), 0)).toBeLessThanOrEqual(SEARCH_MAX_BYTES);
      // In byte order: agents/a.md, 15 files of 1 MiB (the 16th is over the budget), kortix.yaml; never the unsized file.
      expect([...read].sort()).toEqual(['agents/a.md', ...BIG_NAMES.slice(0, 15), 'kortix.yaml']);
      expect(res.body.results.map((m: { path: string }) => m.path)).toEqual(BIG_NAMES.slice(0, 15));
      const skippedLine = info.mock.calls.find(([message]) => String(message).includes('content search'));
      expect(skippedLine?.[1]).toEqual({ binary: 0, too_large: 0, over_budget: 50 + 1 });
    } finally {
      info.mockRestore();
    }
  });

  test('a one-file change in a tree over the diff bound reads only that file when the path index names it', async () => {
    expect(BIG_NAMES.length * MIB).toBeGreaterThan(DIFF_BLOB_FETCH_MAX_BYTES);
    // V3: the path index names the change, for the version's diff and for the range V1..V3.
    let from = fake.reads.length;
    const diff = await asOther(`/commits/${V(3)}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.body.patch).toBe(`${V(3)}\ndiff --git a/agents/a.md b/agents/a.md\nindex ${blobId('A.\n').slice(0, 7)}..${blobId('B.\n').slice(0, 7)} 100644\n--- a/agents/a.md\n+++ b/agents/a.md\n@@ -1 +1 @@\n-A.\n+B.\n`);
    expect(contentReads(from)).toEqual(['agents/a.md', 'agents/a.md']);
    from = fake.reads.length;
    expect((await asOther(`/version-diff?from=${V(3)}&into=${V1}`)).body).toMatchObject({ files_changed: 1, additions: 1, deletions: 1 });
    expect(contentReads(from)).toEqual(['agents/a.md', 'agents/a.md']);
    // V4 has no row: its diff would read every file, which is over the bound. Nothing is read.
    from = fake.reads.length;
    const detail = await asOther(`/commits/${V(4)}`);
    expect([detail.status, detail.body.files]).toEqual([200, []]);
    expect((await asOther(`/commits/${V(4)}/diff`)).status).toBe(413);
    const range = await asOther(`/version-diff?from=${V(4)}&into=${V1}`);
    expect(range.status).toBe(400);
    expect(range.body.error).toContain('MB of file content');
    expect(contentReads(from)).toEqual([]);
  });

  test('a change that keeps the size and the listed time shows in a diff, with path index rows and without', async () => {
    const blob = (text: string) => blobId(text).slice(0, 7);
    const sameChanged = { path: 'same.md', old_path: null, status: 'modified', additions: 1, deletions: 1 };
    const patch = (id: string, a: string, b: string) =>
      `${id}\ndiff --git a/same.md b/same.md\nindex ${blob(`${a}\n`)}..${blob(`${b}\n`)} 100644\n--- a/same.md\n+++ b/same.md\n@@ -1 +1 @@\n-${a}\n+${b}\n`;
    // V2 has a row: only the path it names is read.
    let from = fake.reads.length;
    expect((await asDiff(`/commits/${V2}`)).body.files).toEqual([sameChanged]);
    expect(contentReads(from)).toEqual(['same.md', 'same.md']);
    expect((await asDiff(`/commits/${V2}/diff`)).body.patch).toBe(patch(V2, 'one', 'two'));
    expect((await asDiff(`/version-diff?from=${V2}&into=${V1}`)).body).toMatchObject({ files_changed: 1, additions: 1, deletions: 1 });
    // V5 has no row: every file is read and compared byte for byte.
    from = fake.reads.length;
    expect((await asDiff(`/commits/${V(5)}`)).body.files).toEqual([sameChanged]);
    expect(contentReads(from).sort()).toEqual(EVERY_D_FILE_TWICE);
    expect((await asDiff(`/commits/${V(5)}/diff`)).body.patch).toBe(patch(V(5), 'two', 'six'));
    expect((await asDiff(`/version-diff?from=${V(5)}&into=${V(4)}`)).body).toMatchObject({ files_changed: 1, additions: 1, deletions: 1 });
  });

  test('version-diff over three versions with path index rows reads only the union of their paths, in either direction', async () => {
    for (const [fromRef, intoRef] of [[V(4), V1], [V1, V(4)]]) {
      const from = fake.reads.length;
      expect((await asDiff(`/version-diff?from=${fromRef}&into=${intoRef}`)).body).toMatchObject({ files_changed: 3, additions: 3, deletions: 3 });
      // V2, V3 and V4 name same.md, a.md and b.md; c.md and kortix.yaml are never read.
      expect(contentReads(from).sort()).toEqual(['a.md', 'a.md', 'b.md', 'b.md', 'same.md', 'same.md']);
    }
  });

  test('one version without path index rows in the range makes version-diff compare every file', async () => {
    const from = fake.reads.length;
    // V3 to V5: V5 has no row, and its change (same.md) is in no row of V3 or V4.
    expect((await asDiff(`/version-diff?from=${V(5)}&into=${V2}`)).body).toMatchObject({ files_changed: 3, additions: 3, deletions: 3 });
    expect(contentReads(from).sort()).toEqual(EVERY_D_FILE_TWICE);
  });

  test('a name Platinum refuses (over 255 bytes) is a missing file on content and raw, as on git', async () => {
    const path = `agents/${'a'.repeat(300)}.md`;
    const notFound = { status: 404, body: { error: 'File not found' } };
    const from = fake.reads.length;
    expect(await getJson(`/files/content?path=${path}`)).toEqual(notFound);
    expect(await jsonOf(await call(`/files/raw?path=${path}`))).toEqual(notFound);
    // Platinum was asked and refused the name (its 400), for both reads.
    expect(contentReads(from)).toEqual([path, path]);
    expect(await getJson(`/files/content?path=${path}&ref=${gitSha}`)).toEqual(notFound);
    expect(await jsonOf(await call(`/files/raw?path=${path}&ref=${gitSha}`))).toEqual(notFound);
  });

  test('storage down or the volume gone answers 503 config_volume_unavailable, never 500', async () => {
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => {});
    const unavailable = { error: expect.any(String), code: 'config_volume_unavailable' };
    try {
      // Platinum answers 503 to the read and both resends of it.
      fake.inject(/^content \/agents\/writer\.md$/, 503, 'unavailable', 3);
      const down = await call('/files/content?path=agents/writer.md');
      expect(down.status).toBe(503);
      expect(down.headers.get('Retry-After')).toBe('10');
      expect(await down.json()).toEqual(unavailable);
      fake.clearFaults();

      // The file index is still building after the read's five waits (six reads).
      fake.inject(/^content \/agents\/writer\.md$/, 409, 'index_pending', 6);
      expect(await getJson('/files/content?path=agents/writer.md')).toEqual({ status: 503, body: unavailable });
      fake.clearFaults();

      // The read passed its deadline: a timer that has run out, and the read held at Platinum.
      setConfigReadDeadlineTimer(() => ({ expired: Promise.resolve(), cancel: () => {} }));
      const held = fake.gate();
      try {
        expect(await getJson('/files/raw?path=agents/writer.md')).toEqual({ status: 503, body: unavailable });
      } finally {
        held.release();
        setConfigReadDeadlineTimer();
      }

      // The volume is gone at Platinum.
      const volumeId = [...fake.volumes.keys()].find((id) => id.endsWith('configvolumefileroutes'))!;
      const saved = fake.volumes.get(volumeId)!;
      fake.volumes.delete(volumeId);
      try {
        for (const route of [
          '/files/content?path=agents/writer.md',
          '/files/raw?path=agents/writer.md',
          '/commits',
          `/commits/${V2}`,
          `/commits/${V2}/diff`,
          `/version-diff?from=${V2}&into=${V1}`,
        ]) {
          expect({ route, ...(await getJson(route)) }).toEqual({ route, status: 503, body: unavailable });
        }
        // The list and the search degrade as on git: empty, never an error.
        const list = await call('/files?depth=1');
        expect([list.status, list.headers.get('X-Kortix-Repo-Status')]).toEqual([200, 'unavailable']);
        expect((await getJson('/files/search?q=w&content=1')).body.results).toEqual([]);
      } finally {
        fake.volumes.set(volumeId, saved);
      }
    } finally {
      sleep.mockRestore();
    }
  });
});
