/**
 * What a new config volume version runs besides `notifyConfigVersionSaved`
 * (Config Volume Plan P4.5): the steps of a moved base branch
 * (`afterBaseBranchMoved`, change-request-merge.ts) that read the config.
 * Each reads the served config (`configReaderAt`), so on a workspace served
 * from its volume each reads the head the version made:
 * - the sandbox templates whose identity drifted are pre-built;
 * - each distinct pi package list of the manifest's agents is bundled;
 * - the connectors are reconciled from the manifest (the periodic sweep
 *   stays the backstop).
 * The project snapshot archive is git's only: a version is no commit.
 *
 * A change whose every path is a prompt file (a folder of
 * {@link PROMPT_FOLDERS}, or a root file of {@link PROMPT_FILES}) runs none
 * of them: no step reads those files, and each step reads the volume.
 */
import { logger } from '../../lib/logger';
import { loadProjectRow } from './project-access';

/** Config folders whose files no step reads: agent prompts, skills, workflows, tools, evals, commands, OpenCode files. */
export const PROMPT_FOLDERS = ['agents/', 'skills/', 'workflows/', 'tools/', 'evals/', 'prompts/', 'commands/', 'harnesses/opencode/', '.kortix/opencode/'] as const;
/** Root files no step reads. */
export const PROMPT_FILES: ReadonlySet<string> = new Set(['AGENTS.md', 'CLAUDE.md']);

/** Whether a change of `paths` can change what a step reads: a path that is no prompt file. */
export function changeFeedsVersionSteps(paths: readonly string[]): boolean {
  return paths.some((path) => !PROMPT_FILES.has(path) && !PROMPT_FOLDERS.some((folder) => path.startsWith(folder)));
}

/**
 * Run the steps for version `versionId` of project `projectId`, whose change
 * wrote and removed `paths`. Never throws, never waits: each failure is a log
 * line that names the step, never a path or a value.
 */
export function afterConfigVersionSaved(projectId: string, versionId: string, paths: readonly string[]): void {
  if (!changeFeedsVersionSteps(paths)) return;
  const warn = (step: string) => (error: unknown) =>
    logger.warn(`[config-change] ${step} after config version ${versionId} failed`, {
      projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
  void (async () => {
    const project = await loadProjectRow(projectId);
    if (!project) return;
    // Loaded here, not at module load: the write path imports this module, and none of these is on its import graph.
    const [{ kickProjectTemplatePrebuilds }, { kickPiPackageBundle }, { resolveManifestPiPackageLists }, { syncProjectConnectors }] = await Promise.all([
      import('../../snapshots/builder'),
      import('../../pi-packages/bundle'),
      import('./compile-agent-config'),
      import('../../connectors/sync'),
    ]);
    // A version lands as a merge does: `source` is a value of the public
    // `ProjectSnapshotBuild.source` union (@kortix/sdk), which has no config member.
    kickProjectTemplatePrebuilds(project, { accountId: project.accountId, source: 'cr-merge' });
    void resolveManifestPiPackageLists(project, project.defaultBranch)
      .then((lists) => {
        for (const packages of lists) kickPiPackageBundle(packages, { projectId, source: 'cr-merge' });
      })
      .catch(warn('pi package bundle'));
    const synced = await syncProjectConnectors(projectId, project.accountId);
    if (synced.errors.length) logger.warn('[config-change] connector reconcile had errors', { projectId, versionId, count: synced.errors.length });
  })().catch(warn('a step'));
}
