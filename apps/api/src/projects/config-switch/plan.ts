/**
 * What a switch of a workspace to its config volume would do, read from git
 * and from the stores, with nothing written: no Drive row, no volume, no
 * service account. A dry run answers it; the switch (./switch.ts) makes the
 * same plan and stops at its first refusal, so what a dry run says is what
 * the switch does.
 */
import { refuseReservedDriveNames } from '../../drives/reserved-names';
import { projectFolderCopyOf } from '../../drives/project-folder';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { templateDockerfilePaths } from '../../snapshots/templates';
import { type AgentSplitCheck, checkAgentSplit } from '../agent-split';
import { gitConfigImportReader, type GitConfigImportReader, type GitConfigTip } from '../config-source';
import { lazyGitProject } from '../config-source/git';
import { memoryVersion, type MemoryFile } from '../config-source/memory';
import { servableVolumeHead } from '../config-source/types';
import { configTreePages, findConfigVolume, readConfigFileBytes, type ConfigVolume } from '../config-volume';
import { CONFIG_IMPORT_ROUTE_LIMITS, ConfigImportRefusedError, keptVolumeHead, tipRefusals } from '../config-volume/import';
import { PROJECT_FOLDER_IMPORT_ROUTE_LIMITS, PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS } from '../config-volume/project-folder-import';
import { refreshMirror } from '../git/mirror';
import { withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import { type FolderCopyPlan, planFolderCopy } from './folder';
import { CONFIG_SWITCH_SCRIPT, switchRefusalOf } from './errors';

export interface ConfigSwitchOptions {
  /** `route`: what one request may read and write. `script`: no bound but the storage's own. */
  limits: 'route' | 'script';
  /** Switch although Files cannot hold some of the repository's files: only git keeps them. */
  acceptLeftOut: boolean;
}

export interface ConfigSwitchPlan {
  /** The project as it reads now, and its metadata once the flag is written. */
  project: ProjectRow;
  after: Record<string, unknown>;
  tip: GitConfigTip | null;
  reader: GitConfigImportReader;
  /** The flag is on already: only what is missing is brought. */
  on: boolean;
  /** The config: `import` git's tree, or keep the volume's head because it holds what git does not (`keep`) or serves already (`served`). */
  config: 'import' | 'keep' | 'served';
  /** Null: the folder is complete already. */
  folder: FolderCopyPlan | null;
  /** Null: `path_access` does not turn on with the write. */
  split: AgentSplitCheck | null;
  /** The config files the workspace has before the split: path and size. */
  configFiles: MemoryFile[];
  /** Every reason not to switch, in the order the switch meets them. */
  refusals: Error[];
}

const READ_CONCURRENCY = 8;

/** The plan for `project`, whose metadata reads `after` once the flag is written; null when the switch has nothing to bring (no repository). */
export async function planConfigSwitch(project: ProjectRow, after: Record<string, unknown>, opts: ConfigSwitchOptions): Promise<ConfigSwitchPlan | null> {
  if (!project.repoUrl) return null;
  const on = resolveFeatureFlag(project.metadata, 'config_volume');
  const cv = await findConfigVolume(project.projectId);
  const copy = projectFolderCopyOf(project.metadata);
  const kept = on && servableVolumeHead(cv?.head) ? null : await keptVolumeHead(project.projectId, !on && !!copy?.copying.length);
  const config = on && servableVolumeHead(cv?.head) ? 'served' : kept ? 'keep' : 'import';
  const splits = !resolveFeatureFlag(project.metadata, 'path_access') && resolveFeatureFlag(after, 'path_access');
  const folderDone = on && copyIsWhole(project.metadata);
  const reader = gitConfigImportReader(project, { templateDockerfiles: await templateDockerfilePaths(project.projectId) });
  const plan: ConfigSwitchPlan = { project, after, tip: null, reader, on, config, folder: null, split: null, configFiles: [], refusals: [] };
  if (config === 'served' && folderDone && !splits) return plan;
  /** Runs a step; its refusal goes on the list and the plan goes on. A failure that is no refusal throws. */
  const step = async (run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      if (!switchRefusalOf(err)) throw err;
      plan.refusals.push(err as Error);
    }
  };

  if (config === 'import' || !folderDone) {
    await step(async () => {
      plan.tip = await reader.tip();
    });
  }
  const { tip } = plan;
  if (config === 'import' && tip) {
    // An existing volume compares trees and saves the difference: only a first import is bounded.
    plan.refusals.push(...tipRefusals(project.projectId, tip, opts.limits === 'route' && !cv ? CONFIG_IMPORT_ROUTE_LIMITS : undefined, CONFIG_SWITCH_SCRIPT));
  }
  const bounded = plan.refusals.some((err) => err instanceof ConfigImportRefusedError && err.code === 'config_import_use_script');
  if (!folderDone && tip) {
    await step(async () => {
      const repoPath = await refreshMirror(await lazyGitProject(project, withProjectGitAuth)(), false, { freshRef: tip.sha });
      const { plan: folder, refusals } = await planFolderCopy({
        project,
        repoPath,
        sha: tip.sha,
        config: new Set(tip.files.map((file) => file.path)),
        limits: opts.limits === 'route' ? { ...PROJECT_FOLDER_IMPORT_ROUTE_LIMITS, script: CONFIG_SWITCH_SCRIPT } : PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS,
        // On already: what Files cannot hold is missing with or without this run, and the report names it.
        acceptLeftOut: opts.acceptLeftOut || on,
        heal: on,
      });
      plan.folder = folder;
      plan.refusals.push(...refusals);
    });
  }
  if (splits) await step(() => refuseReservedDriveNames(project.projectId));
  // Past the request's bound the files are not read here either: the script answers the rest.
  if (splits && !bounded) {
    await step(async () => {
      const files = config === 'import' ? (tip?.manifestPath ? await reader.read(tip) : null) : await volumeFiles(cv!, kept ?? cv!.head!);
      if (!files) return;
      plan.configFiles = files;
      const version = memoryVersion(config === 'import' ? tip!.sha : (kept ?? cv!.head!), files, project.manifestPath ?? null);
      plan.split = await checkAgentSplit({ ...project, metadata: after } as ProjectRow, version);
      plan.refusals.push(...plan.split.refusals);
    });
  }
  return plan;
}

const copyIsWhole = (metadata: unknown): boolean => {
  if (resolveFeatureFlag(metadata, 'config_one_tree')) return true;
  const copy = projectFolderCopyOf(metadata);
  return copy !== null && copy.copying.length === 0;
};

async function volumeFiles(cv: ConfigVolume, at: string): Promise<MemoryFile[]> {
  const listed = [];
  for await (const page of configTreePages(cv, at)) listed.push(...page);
  return mapWithConcurrency(listed, READ_CONCURRENCY, async (entry) => ({
    path: entry.path,
    bytes: await readConfigFileBytes(cv, entry.path, { at }),
    mode: ((entry.mode ?? 0) & 0o111 ? 0o755 : 0o644) as MemoryFile['mode'],
  }));
}
