/**
 * The agent grants a file editor save on a workspace served from git would
 * land (`PUT /workspaces/:id/files/content` on the default branch). That route
 * commits straight to the branch, so it runs the grant ceiling the shared
 * config save runs (`config-source/apply-change.ts` check 4) itself: the
 * manifest at the branch tip, then the same manifest with the edited file in
 * place (`readManifestFromRepo` `withFile`), compared by
 * `assertWriterMayGiveGrants`. A file the manifest does not reach leaves the
 * grants equal, so nothing is asked.
 */
import { ManifestImportError, manifestCandidatePaths } from '@kortix/manifest-schema';
import type { Actor } from '../../iam/actor';
import { assertWriterMayGiveGrants } from '../../iam/agent-grant-ceiling';
import { grantsOfManifestText, unreadManifestGrants } from '../agents/grants';
import { readManifestFromRepo } from '../git/files';
import type { GitBackedProject } from '../git/types';

/** The grants of the manifest at `ref`, with `file` in place when given. A manifest whose imports do not resolve reads as `apply-change.ts` reads one: the root's grants, governed. */
async function grantsAt(project: GitBackedProject, ref: string, file?: { path: string; content: string }) {
  const candidates = manifestCandidatePaths(project.manifestPath);
  const withFile = file ? { withFile: file } : {};
  try {
    const read = await readManifestFromRepo(project, candidates, ref, { strictRef: true, ...withFile });
    return grantsOfManifestText(read?.content ?? null);
  } catch (error) {
    if (!(error instanceof ManifestImportError)) throw error;
    const root = await readManifestFromRepo(project, candidates, ref, { strictRef: true, resolveImports: false, ...withFile });
    return unreadManifestGrants(grantsOfManifestText(root?.content ?? null));
  }
}

/** Throws 403 when saving `file` on `ref` gives an agent more than `actor` may give (`assertWriterMayGiveGrants`). */
export async function assertFileSaveGivesNoGrant(actor: Actor, project: GitBackedProject, ref: string, file: { path: string; content: string }): Promise<void> {
  const [before, after] = await Promise.all([grantsAt(project, ref), grantsAt(project, ref, file)]);
  await assertWriterMayGiveGrants(actor, project.projectId, before, after);
}
