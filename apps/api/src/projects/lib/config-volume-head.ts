import { resolveFeatureFlag } from '../../feature-flags/registry';
import { configSourceFor, type ConfigStoreProject } from '../config-source';
import { VOLUME_VERSION_ID } from '../config-source/volume';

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
