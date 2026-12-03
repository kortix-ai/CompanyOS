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
 *   volume, with version ids where git has commit shas.
 * - A git sha `ref` still reads git; a branch name means the volume head.
 * - A path that is not on the volume answers as a missing path.
 * - `PUT files/content` answers 409 `served_from_config_volume`.
 * - Flag off: every route answers from git as before, a write commits, and a
 *   volume version id still reads the volume.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { recordVersionPaths } = await import('../projects/config-volume/paths');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const V1 = V(1);
const V2 = V(2);
const MANIFEST = 'default_agent: writer\nagents:\n  writer:\n    prompt_file: agents/writer.md\n';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
const V1_FILES = { 'kortix.yaml': MANIFEST, 'agents/writer.md': 'You write.\n', 'skills/notes/SKILL.md': '# Notes\n', 'logo.png': PNG };
const V2_FILES = { ...V1_FILES, 'agents/writer.md': 'You write well.\nAlways.\n', 'agents/editor.md': 'You edit.\n' };
const GIT_FILES = { 'kortix.yaml': MANIFEST, 'agents/writer.md': 'From git.\n', 'memory/notes.md': 'remember\n' };

const fake = fakePlatinum();
const upstream = createLocalGitUpstream('config-volume-file-routes', GIT_FILES);
const OWNER = crypto.randomUUID();
let projectId = '';
let secret = '';
let gitSha = '';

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
});

afterAll(async () => {
  fake.uninstall();
  if (projectId) {
    await db.execute(sql`delete from kortix.account_tokens where project_id = ${projectId}`);
    await db.delete(projects).where(eq(projects.projectId, projectId));
  }
  upstream.remove();
});

async function setFlag(on: boolean) {
  await db.update(projects).set({ metadata: { experimental: { config_volume: on } } }).where(eq(projects.projectId, projectId));
}

const call = (path: string, init: RequestInit = {}) =>
  app.request(`/v1/projects/${projectId}${path}`, { ...init, headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', ...init.headers } });
const getJson = async (path: string) => {
  const res = await call(path);
  return { status: res.status, body: (await res.json()) as any };
};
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
});
