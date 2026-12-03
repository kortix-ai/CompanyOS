/**
 * Integration test (real Postgres, the real artifact routes and content
 * server, Platinum faked at `fetch`): an artifact in the project folder
 * `/Project` (Config Volume Plan P6.1, drives/project-folder.ts). The
 * project's import made the folder. The world is
 * `helpers/project-folder-access.ts`.
 *
 * Artifacts (`/v1/projects/:id/artifacts…`) give nothing of `/Project` beyond
 * Files. A project admin who manages artifacts, public links included, but has
 * no file rights does not find one there shared with the whole project: it is
 * not listed, and read, content, history, pin, PATCH, save and delete answer
 * 404. The account owner, who may read it in Files, lists and reads it. A
 * session-bound credential saves at its session's level; with the flag off
 * nobody reaches it. Nothing in it is shared as an artifact: `POST
 * …/artifacts/share` and a PATCH to `project`, to `public` or to a new
 * recipient answer 400 `project_folder_not_shareable`; a rename and `private`
 * pass. The content server serves none of it: its view URL, public page and
 * metadata answer 404, while an artifact outside it is served. With the flag
 * off and no folder made, `/Project` is an ordinary folder and its public
 * artifact is served as before.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import {
  ACCOUNT,
  as,
  codeOf,
  driveId,
  installProjectFolderAccessSuite,
  level,
  OWNER,
  OWNER_OWN,
  PROJECT,
  PUBLISHER,
  READER,
  setProject,
  volumeName,
  WRITER,
} from './helpers/project-folder-access';

const { artifacts } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { headOf, platinum, putFakeFile } = await import('./helpers/config-import');

installProjectFolderAccessSuite('project-folder-artifacts');

describe('an artifact gives nothing of /Project beyond Files', () => {
  const HANDBOOK = '/Project/Handbook';
  /** Shared with the whole project, before Kortix owned the folder, by a person who may write it. */
  let handbookId = '';
  /** A public artifact outside `/Project`. */
  let outsideId = '';
  const route = (artifactId: string, rest = '') => `/v1/projects/${PROJECT}/artifacts/${artifactId}${rest}`;
  const listedIds = async (who: string) => {
    const res = await as(who, `/v1/projects/${PROJECT}/artifacts`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { artifacts: Array<{ artifact_id: string }> }).artifacts.map((a) => a.artifact_id);
  };
  const shareArtifact = (who: string, path: string) => as(who, `/v1/projects/${PROJECT}/artifacts/share`, { method: 'POST', body: JSON.stringify({ path }) });
  const saveArtifact = (who: string, text: string) => as(who, route(handbookId), { method: 'PUT', body: JSON.stringify({ files: { 'index.md': { content: text } } }) });
  const patchArtifact = (who: string, patch: Record<string, unknown>) => as(who, route(handbookId), { method: 'PATCH', body: JSON.stringify(patch) });
  const handbook = () => Buffer.from(headOf(platinum.volumes.get(volumeName)!).files.get(`${HANDBOOK}/index.md`)!.bytes).toString();
  const sharing = async () =>
    (await db.select({ visibility: artifacts.visibility, sharedWith: artifacts.sharedWithUserIds }).from(artifacts).where(eq(artifacts.artifactId, handbookId)))[0];
  const setVisibility = (artifactId: string, visibility: 'project' | 'public') => db.update(artifacts).set({ visibility }).where(eq(artifacts.artifactId, artifactId));
  /** The status the unauthenticated content server answers: a view URL (`/s/…`), a public page (`/p/…`), its metadata (`/meta/…`). */
  const served = async (url: string) => [url, (await app.request(url)).status];
  const viewUrl = async (artifactId: string) => ((await (await as(OWNER, route(artifactId))).json()) as { view_url: string }).view_url;

  beforeAll(async () => {
    putFakeFile(volumeName, `${HANDBOOK}/index.md`, Buffer.from('# Handbook\n'));
    putFakeFile(volumeName, '/Shared/Brief/index.md', Buffer.from('# Brief\n'));
    putFakeFile(volumeName, '/Shared/Outside/index.md', Buffer.from('# Outside\n'));
    const rows = await db
      .insert(artifacts)
      .values([
        { projectId: PROJECT, accountId: ACCOUNT, driveId, root: HANDBOOK, entry: 'index.md', folder: true, title: 'Handbook', type: 'doc', visibility: 'project', createdByUserId: WRITER },
        { projectId: PROJECT, accountId: ACCOUNT, driveId, root: '/Shared/Outside', entry: 'index.md', folder: true, title: 'Outside', type: 'doc', visibility: 'public', createdByUserId: WRITER },
      ])
      .returning();
    handbookId = rows.find((r) => r.root === HANDBOOK)!.artifactId;
    outsideId = rows.find((r) => r.root === '/Shared/Outside')!.artifactId;
  });

  test('artifact rights without file rights: a /Project artifact shared with the project is not listed, and every route answers 404', async () => {
    expect(await listedIds(PUBLISHER)).not.toContain(handbookId);
    const calls: Array<[string, string, unknown]> = [
      ['GET', '', undefined],
      ['GET', '/content', undefined],
      ['GET', '/versions', undefined],
      ['PUT', '/pin', undefined],
      ['PATCH', '', { visibility: 'public' }],
      ['PUT', '', { files: { 'index.md': { content: '# Rewritten\n' } } }],
      ['DELETE', '', undefined],
    ];
    for (const [method, rest, body] of calls) {
      const res = await as(PUBLISHER, route(handbookId, rest), { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect([method, rest, res.status]).toEqual([method, rest, 404]);
    }
    // Nothing changed: the bytes, the sharing, the row.
    expect(handbook()).toBe('# Handbook\n');
    expect(await sharing()).toEqual({ visibility: 'project', sharedWith: [] });
    const shared = await shareArtifact(PUBLISHER, HANDBOOK);
    expect(shared.status).toBe(404);
    expect(await codeOf(shared)).toBe('not_found');
    // Outside /Project the admin rule still reaches: the publisher shares a folder there, and lists it.
    const brief = await shareArtifact(PUBLISHER, '/Shared/Brief');
    expect(brief.status).toBe(201);
    expect(await listedIds(PUBLISHER)).toContain(((await brief.json()) as { artifact_id: string }).artifact_id);
  });

  test('who may read it in Files finds it: the account owner lists and reads it', async () => {
    expect(await listedIds(OWNER)).toContain(handbookId);
    const res = await as(OWNER, route(handbookId));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { path: string }).path).toBe(HANDBOOK);
  });

  test('a person who may write /Project shares nothing in it either: 400 project_folder_not_shareable', async () => {
    const refused = await shareArtifact(OWNER, HANDBOOK);
    expect(refused.status).toBe(400);
    expect(await codeOf(refused)).toBe('project_folder_not_shareable');
  });

  test('its sharing only narrows: project, public or a new recipient answers 400 project_folder_not_shareable; a rename and private pass', async () => {
    try {
      for (const patch of [{ visibility: 'public' }, { visibility: 'project' }, { shared_with_user_ids: [READER] }]) {
        const refused = await patchArtifact(OWNER, patch);
        expect([patch, refused.status, await codeOf(refused)]).toEqual([patch, 400, 'project_folder_not_shareable']);
      }
      expect(await sharing()).toEqual({ visibility: 'project', sharedWith: [] });
      expect((await patchArtifact(OWNER, { title: 'Handbook (old)' })).status).toBe(200);
      expect((await patchArtifact(OWNER, { visibility: 'private' })).status).toBe(200);
      expect(await sharing()).toEqual({ visibility: 'private', sharedWith: [] });
    } finally {
      await setVisibility(handbookId, 'project');
    }
  });

  test("a session-bound credential saves at its session's level, never its person's: the owner's session is refused, the owner saves", async () => {
    expect(await level(OWNER_OWN, OWNER)).toBe('read');
    const refused = await saveArtifact(OWNER_OWN, '# From a session\n');
    expect(refused.status).toBe(403);
    expect(await codeOf(refused)).toBe('artifact_read_only');
    expect(handbook()).toBe('# Handbook\n');
    expect((await saveArtifact(OWNER, '# From the owner\n')).status).toBe(200);
    expect(handbook()).toBe('# From the owner\n');
  });

  test('the content server serves nothing in /Project: its view URL, public page and metadata answer 404; outside it they serve', async () => {
    // Made public before Kortix owned the folder.
    await setVisibility(handbookId, 'public');
    try {
      for (const url of [await viewUrl(handbookId), `/v1/artifacts/p/${handbookId}/`, `/v1/artifacts/meta/${handbookId}`]) {
        expect(await served(url)).toEqual([url, 404]);
      }
      for (const url of [await viewUrl(outsideId), `/v1/artifacts/p/${outsideId}/`, `/v1/artifacts/meta/${outsideId}`]) {
        expect(await served(url)).toEqual([url, 200]);
      }
    } finally {
      await setVisibility(handbookId, 'project');
    }
  });

  test('flag off and no folder made: /Project is an ordinary folder, and its public artifact is served and listed as before', async () => {
    await setProject({ configVolume: false, made: false });
    await setVisibility(handbookId, 'public');
    try {
      for (const url of [`/v1/artifacts/p/${handbookId}/`, `/v1/artifacts/meta/${handbookId}`]) {
        expect(await served(url)).toEqual([url, 200]);
      }
      expect(await listedIds(PUBLISHER)).toContain(handbookId);
    } finally {
      await setVisibility(handbookId, 'project');
      await setProject({ configVolume: true, made: true });
    }
  });

  test('flag off after the import: nobody reaches /Project through an artifact, an account owner included (404)', async () => {
    await setProject({ configVolume: false, made: true });
    try {
      expect((await as(OWNER, route(handbookId))).status).toBe(404);
      expect((await saveArtifact(OWNER, '# Flag off\n')).status).toBe(404);
      expect(handbook()).toBe('# From the owner\n');
    } finally {
      await setProject({ configVolume: true, made: true });
    }
  });
});
