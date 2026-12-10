/**
 * Resolve a feature flag when the caller holds a project id but not the
 * project row. Kept out of ./registry so that registry stays pure (config
 * only, no database) and remains importable from unit tests without a DB.
 *
 * Prefer {@link resolveFeatureFlag} directly whenever the project row is
 * already loaded — this helper costs one extra query.
 */
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { resolveFeatureFlag, type FeatureFlagKey } from './registry';
import { projectsView } from '../workspaces/rows';

/** Effective per-project state for one flag. Unknown project ⇒ false. */
export async function projectFeatureFlagEnabled(
  projectId: string,
  key: FeatureFlagKey,
): Promise<boolean> {
  const metadata = await projectMetadataOf(projectId);
  if (metadata === undefined) return false;
  return resolveFeatureFlag(metadata, key);
}

/** The project's metadata, in the one statement {@link projectFeatureFlagEnabled} runs; undefined for an unknown project. */
export async function projectMetadataOf(projectId: string): Promise<unknown> {
  const [row] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  return row ? row.metadata : undefined;
}
