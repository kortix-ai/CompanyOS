import { createHash } from 'node:crypto';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { projectsView as projects } from '../workspaces/rows';
import { artifactSight, entryVersion, getArtifact, readArtifactFile, type Viewer } from '../artifacts/service';
import { privateChannelFoldersFor } from '../drives/service';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { PROJECT_ACTIONS } from '../iam/actions';
import { actorForUser } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { db } from '../shared/db';
import { configSourceFor } from './config-source';
import { resolveServedCommit } from './git/files';
import { getDiffBetweenShas } from './git/merge';
import { withProjectGitAuth } from './lib/git';
import { loadProjectRow } from './lib/project-access';
import { resourceDeniersAtRefs } from './lib/project-resources';
import type { loadProjectForUser } from './lib/http-project-access';

export type ReviewProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;
export class ReviewError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 422, message: string) { super(message); }
}
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const path = z.string().min(1).max(512).refine(value =>
  !/[\\\p{Cc}]/u.test(value) && !value.split('/').some(s => ['', '.', '..', '.git'].includes(s)));
export const partSchema = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['image', 'video', 'capture']), path, ref: sha }).strict(),
  z.object({ type: z.literal('diff'), base: sha, head: sha }).strict(),
  z.object({ type: z.literal('kortix_doc'), artifact_id: z.string().uuid() }).strict(),
]);
type InputPart = z.infer<typeof partSchema>;
type FileRef = { path: string; ref: string };
export type Evidence = Record<string, unknown>;
export const hidden = () => new ReviewError(404, 'Review or evidence unavailable');

export async function reviewDocumentVisible(projectId: string, userId: string, id: string) {
  const row = await getArtifact(projectId, id);
  if (!row || row.type !== 'doc') return false;
  const actor = actorForUser(userId, row.accountId);
  const resource = { type: 'project' as const, id: projectId };
  if (!(await authorize(actor, PROJECT_ACTIONS.PROJECT_ARTIFACT_READ, resource)).allowed) return false;
  const [project] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  if (!project) return false;
  const folders = await privateChannelFoldersFor(projectId, userId, null);
  return (await artifactSight(row, {
    userId, peopleGrants: resolveFeatureFlag(project.metadata, 'path_access'),
    projectWrite: (await authorize(actor, PROJECT_ACTIONS.PROJECT_WRITE, resource)).allowed,
    manageAny: false, privateFolders: folders.visible, allPrivateFolders: folders.all,
    channelFolder: null, boundSessionId: null,
    projectRights: async action => (await authorize(actor, action, resource)).allowed,
  })) === 'shown';
}

async function pinDoc(projectId: string, viewer: Viewer | null, id: string) {
  const row = await getArtifact(projectId, id);
  if (!viewer || !row || row.type !== 'doc' || await artifactSight(row, viewer) !== 'shown') throw hidden();
  const before = await entryVersion(row);
  const response = await readArtifactFile(row, row.entry, null, 'bytes=0-60000');
  if (!response.ok || !before || Number(response.headers.get('content-length')) > 60000) {
    throw new ReviewError(422, 'Choose a document of at most 60 KB.');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 60000 || before !== await entryVersion(row)) {
    throw new ReviewError(409, 'The document changed or exceeds the review size limit.');
  }
  return { type: 'kortix_doc', artifact_id: id, title: row.title, path: row.entry, ref: before, text: bytes.toString('utf8'),
    digest: createHash('sha256').update(bytes).digest('hex') };
}

function mediaType(bytes: Buffer) {
  if (bytes.length < 16) return null;
  if (bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0,3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP') return 'image/webp';
  if (bytes.toString('ascii',4,8) === 'ftyp') return 'video/mp4';
  if (bytes.subarray(0,4).toString('hex') === '1a45dfa3') return 'video/webm';
  return null;
}

export function fileRefs(part: Evidence): FileRef[] {
  if (part.type === 'kortix_doc') return [];
  if (part.type === 'diff') {
    const refs = [part.base, part.head, part.merge_base] as string[];
    return (part.paths as string[]).flatMap(path => refs.map(ref => ({ ref, path })));
  }
  return [{ path: String(part.path), ref: String(part.ref) }];
}

export async function pinEvidence(loaded: ReviewProject, input: InputPart[], readViewer: () => Promise<Viewer | null>) {
  const project = await withProjectGitAuth(loaded.row);
  const parts: Evidence[] = [];
  let total = 0;
  for (const part of input) {
    if (part.type === 'kortix_doc') {
      parts.push(await pinDoc(loaded.row.projectId, await readViewer(), part.artifact_id));
      continue;
    }
    try {
      if (part.type === 'diff') {
        for (const ref of [part.base, part.head]) {
          if (await resolveServedCommit(project, ref, { freshOnMiss: true }) !== ref) throw hidden();
        }
        const diff = await getDiffBetweenShas(project, part.base, part.head);
        if (!diff.merge_base || !diff.files.length || diff.files.length > 200 || diff.patch_truncated ||
            !diff.patch || Buffer.byteLength(diff.patch) > 256000) {
          throw new ReviewError(422, 'Supply a complete, non-empty diff up to 256 KB and 200 files.');
        }
        const paths = diff.files.flatMap(f => f.old_path ? [f.old_path, f.path] : [f.path]);
        parts.push({ ...part, paths, merge_base: diff.merge_base, patch: diff.patch });
      } else {
        if (await resolveServedCommit(project, part.ref, { freshOnMiss: true, path: part.path }) !== part.ref) throw hidden();
        const bytes = Buffer.from(await configSourceFor(loaded.row).readFileBytes(part.path, { at: part.ref }));
        const mime = mediaType(bytes);
        total += bytes.length;
        if (total > 64 * 1024 * 1024 || !mime || !mime.startsWith(part.type === 'video' ? 'video/' : 'image/')) {
          throw new ReviewError(422, 'Choose valid images or video up to 64 MB total.');
        }
        parts.push({ ...part, mime, size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') });
      }
    } catch (error) {
      if (error instanceof ReviewError) throw error;
      throw hidden();
    }
  }
  const refs = parts.flatMap(fileRefs);
  const at = await resourceDeniersAtRefs({ actor: loaded.actor, projectId: loaded.row.projectId, row: loaded.row },
    refs.map(file => file.ref), 100);
  if (refs.some(file => at(file.ref)?.isDenied(file.path))) throw hidden();
  return parts;
}

export async function reviewerCanReadEvidence(projectId: string, userId: string, parts: Evidence[]) {
  const row = await loadProjectRow(projectId);
  if (!row || !parts.length) return false;
  const actor = actorForUser(userId, row.accountId);
  for (const action of [PROJECT_ACTIONS.PROJECT_REVIEW_READ, PROJECT_ACTIONS.PROJECT_REVIEW_ACT, PROJECT_ACTIONS.PROJECT_FILE_READ]) {
    if (!(await authorize(actor, action, { type: 'project', id: projectId })).allowed) return false;
  }
  const refs = parts.flatMap(fileRefs);
  const at = await resourceDeniersAtRefs({ actor, projectId, row }, refs.map(f => f.ref), 100);
  if (refs.some(f => at(f.ref)?.isDenied(f.path))) return false;
  for (const part of parts) {
    if (part.type === 'kortix_doc' && !await reviewDocumentVisible(projectId, userId, String(part.artifact_id))) return false;
  }
  return true;
}
