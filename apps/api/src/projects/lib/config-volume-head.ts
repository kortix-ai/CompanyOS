import { resolveFeatureFlag } from '../../feature-flags/registry';
import type { ParsedManifest } from '../trigger-types';
import { configSourceFor, configVolumeFlag, type ConfigStoreProject } from '../config-source';
import type { ConfigManifestReadOptions } from '../config-source/types';
import { ConfigVolumeNoManifestError, VOLUME_VERSION_ID } from '../config-source/volume';

/**
 * The config volume head version id (`vc_…`) when the workspace is served
 * from its config volume, else null (git serves it).
 *
 * The flag is read from the row's `metadata`: flag off costs no query and no
 * git call. Flag on: `head()` of the project's config store, one query when
 * the workspace has a volume head; with none, the store answers git's head
 * and this answers null.
 */
export async function servedConfigVolumeHead(project: ConfigStoreProject & { metadata: unknown }): Promise<string | null> {
  if (!resolveFeatureFlag(project.metadata, 'config_volume')) return null;
  const head = await configSourceFor(project).head();
  return VOLUME_VERSION_ID.test(head) ? head : null;
}

/**
 * The current manifest for a reader that decides access or governance (the
 * agent roster and grants, the triggers). On git, null is "no manifest", the
 * blank manifest, as before. A config volume version without a manifest
 * throws `ConfigVolumeNoManifestError`: the blank manifest grants every
 * secret, and a volume version must never read as it.
 *
 * Costs nothing more while the manifest is there. With none, the flag (no
 * query for a project that carries `metadata`) and, flag on, the store's
 * `head()` tell the two apart; flag off adds no git call. A volume read that
 * failed throws its own error, never this one.
 */
export async function readAccessManifest(
  project: ConfigStoreProject,
  opts?: ConfigManifestReadOptions,
): Promise<ParsedManifest | null> {
  const source = configSourceFor(project);
  const manifest = await source.readManifest(opts);
  if (manifest || !(await configVolumeFlag(project))) return manifest;
  const head = await source.head();
  if (!VOLUME_VERSION_ID.test(head)) return null;
  // Without `rethrowReadErrors` a failed read also answers null. Read again
  // strictly: a failure throws as itself, and only a version that holds no
  // manifest is reported as one.
  const strict = opts?.rethrowReadErrors ? null : await source.readManifest({ ...opts, rethrowReadErrors: true });
  if (strict) return strict;
  throw new ConfigVolumeNoManifestError(project.projectId, head);
}
