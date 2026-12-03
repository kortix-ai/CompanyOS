/**
 * The one place that picks a project's config store; the `config_volume`
 * flag switch lands here and nowhere else. The factories are synchronous and
 * do no I/O: the store resolves what it needs on its first method call.
 *
 * The reader. A project is served from its config volume when BOTH hold:
 * - the flag `config_volume` resolves on for it;
 * - the workspace has a `config_volumes` row with a head.
 * Otherwise git serves, exactly as before. The second condition exists for
 * the switch `KORTIX_CONFIG_VOLUMES=on`: it turns the flag on for every
 * workspace, and a workspace that was not imported yet keeps reading git
 * (with one warning per workspace per replica).
 *
 * The flag is decided on the first method call and kept for the store's
 * lifetime (a store is made for one request):
 * - a project that carries `metadata` (a `ProjectRow`): `resolveFeatureFlag`,
 *   no query, so a flag-off row runs the same SQL as the git store alone;
 * - any other form (a bare `GitBackedProject`, a row without `metadata`): one
 *   query (`projectFeatureFlagEnabled`), once per store, and none while the
 *   flag is unavailable (no Platinum key, or the kill switch `off`).
 * The volume head is read per call, never pinned: a caller that wants one
 * view reads `head()` and passes `at`.
 *
 * The writer: every project keeps the git writer (the volume write path is
 * plan task P4.1). A workspace served from its config volume that is then
 * written through git diverges: the write lands in git, and reads keep
 * serving the volume. A known limit until the write path lands.
 */
import { featureFlagDef, resolveFeatureFlag } from '../../feature-flags/registry';
import { projectFeatureFlagEnabled } from '../../feature-flags/for-project';
import { logger } from '../../lib/logger';
import { type ConfigStoreProject, gitConfigSource, gitConfigWriter } from './git';
import { ConfigVersionInvalidError, type ConfigSource, type ConfigWriter } from './types';
import { NO_VOLUME_HEAD, type NoVolumeHead, volumeConfigReader } from './volume';

export type { ConfigStoreProject } from './git';
export {
  ConfigPathInvalidError,
  ConfigVersionInvalidError,
  type ConfigGitRefresh,
  type ConfigManifestAtOptions,
  type ConfigManifestFile,
  type ConfigManifestLegacy,
  type ConfigManifestReadOptions,
  type ConfigSource,
  type ConfigWrite,
  type ConfigWriteResult,
  type ConfigWriter,
} from './types';

/** Whether the `config_volume` flag is on for `project`: see the header for the cost of each project form. */
async function configVolumeFlag(project: ConfigStoreProject): Promise<boolean> {
  if ('metadata' in project) return resolveFeatureFlag(project.metadata, 'config_volume');
  if (!featureFlagDef('config_volume').available()) return false;
  return projectFeatureFlagEnabled(project.projectId, 'config_volume');
}

const NO_HEAD_WARNED_MAX = 10_000;
// replica-local: workspaces this replica warned about (flag on, no config
// volume head), so each is logged once. Cleared when it reaches 10,000.
const noHeadWarned = new Set<string>();

function warnNoVolumeHead(projectId: string): void {
  if (noHeadWarned.has(projectId)) return;
  if (noHeadWarned.size >= NO_HEAD_WARNED_MAX) noHeadWarned.clear();
  noHeadWarned.add(projectId);
  logger.warn(`[config-source] the config_volume flag is on for project ${projectId}, but its config volume has no head: reading git`);
}

/** For tests: forget the workspaces this replica warned about. */
export function resetConfigSourceWarnings(): void {
  noHeadWarned.clear();
}

/** The reader of this project's config store: see the header for the rule. */
export function configSourceFor(project: ConfigStoreProject): ConfigSource {
  const git = gitConfigSource(project);
  const volume = volumeConfigReader({ projectId: project.projectId, manifestPath: project.manifestPath ?? null });
  let flag: Promise<boolean> | undefined;
  /** The flag, decided once per store. A failed lookup is not kept: the next call asks again. */
  const flagOn = () => {
    flag ??= configVolumeFlag(project).catch((err: unknown) => {
      flag = undefined;
      throw err;
    });
    return flag;
  };
  /** The volume's answer, or git's when the workspace has no config volume head. */
  async function served<T>(on: boolean, viaVolume: () => Promise<T | NoVolumeHead>, viaGit: () => Promise<T>): Promise<T> {
    if (!on) return viaGit();
    const got = await viaVolume();
    if (got !== NO_VOLUME_HEAD) return got;
    warnNoVolumeHead(project.projectId);
    return viaGit();
  }
  return {
    head: async () => served(await flagOn(), () => volume.head(), () => git.head()),
    readFile: async (path, opts) => served(await flagOn(), () => volume.readFile(path, opts), () => git.readFile(path, opts)),
    readTree: async (opts) => served(await flagOn(), () => volume.readTree(opts), () => git.readTree(opts)),
    /**
     * Git: the git batch warmup. Volume: nothing (the volume client has no
     * batch read), and no query: a flag-on workspace that still reads git
     * goes without the warmup. Never fails for the flag lookup.
     */
    prefetchFiles: async (paths, opts) => {
      const on = await flagOn().catch(() => true);
      if (!on) await git.prefetchFiles(paths, opts);
    },
    readManifest: async (opts) => {
      let on: boolean;
      try {
        on = await flagOn();
      } catch (err) {
        // A flag lookup that failed is a read that failed: the git read's rule (manifest-io.ts).
        if (opts?.rethrowReadErrors) throw err;
        return null;
      }
      return served(on, () => volume.readManifest(opts), () => git.readManifest(opts));
    },
    readManifestAt: async (at, opts) => {
      // Neither store reads a manifest at no version: refused before any I/O.
      if (at === undefined) throw new ConfigVersionInvalidError('', 'readManifestAt needs a version');
      return served(await flagOn(), () => volume.readManifestAt(at, opts), () => git.readManifestAt(at, opts));
    },
  };
}

/** The writer of this project's config store. */
export function configWriterFor(project: ConfigStoreProject): ConfigWriter {
  return gitConfigWriter(project);
}
export {
  CONFIG_PATH_CLASSES,
  NO_CONFIG_REFERENCES,
  configPathClass,
  configReferences,
  isConfigPath,
  isContentPath,
  type ConfigPathClass,
  type ConfigPathRules,
  type ConfigReferences,
} from './config-paths';
export {
  CONFIG_IMPORT_FILE_MAX_BYTES,
  CONFIG_IMPORT_TREE_MAX_BYTES,
  ConfigImportRefusedError,
  gitConfigImportReader,
  type ConfigClassCounts,
  type ConfigImportParseError,
  type ConfigImportRefusal,
  type ConfigImportRefusalDetail,
  type GitConfigFile,
  type GitConfigImportOptions,
  type GitConfigImportReader,
  type GitConfigTip,
} from './git-import';
