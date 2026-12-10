/**
 * View mode (Drive-style Access Plan A5.1): a session's box gets its view of
 * the config only when `path_access` is on AND the workspace is seeded.
 *
 * The seed (PR6b, A2.3) freezes each agent's live config rule into config
 * grants, then writes the project marker `path_access_seed = { version, at }`.
 * Before it, an agent has no grant that says what it reads, and a view built
 * from the live rule's floor would be the whole tree (trap T12:
 * `KORTIX_PATH_ACCESS=on` seeds nothing). So an unseeded workspace runs as
 * with the flag off: today's variants, today's repository access, no agent
 * switch refusal.
 *
 * Pure: both terms come from the project row's metadata, with no query. A
 * leaf module: the session lifecycle (projects/lib) imports it without the
 * config release graph.
 */
import { resolveFeatureFlag } from '../feature-flags/registry';

/** The project metadata key of the seed marker (`PATH_ACCESS_SEED_KEY` on PR6b's branch). */
const PATH_ACCESS_SEED_KEY = 'path_access_seed';

/**
 * The workspace was seeded: its metadata holds the seed marker `{ version,
 * at }`, both strings. The same rule as PR6b's `pathAccessSeedOf`
 * (iam/path-access.ts on that branch), which replaces this body when both
 * land.
 */
export function pathAccessSeeded(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const marker = (metadata as Record<string, unknown>)[PATH_ACCESS_SEED_KEY];
  if (!marker || typeof marker !== 'object') return false;
  const { version, at } = marker as Record<string, unknown>;
  return typeof version === 'string' && typeof at === 'string';
}

/**
 * View mode: `path_access` resolves on for the project row and the workspace
 * is seeded. Whether the config volume serves the workspace is the caller's
 * next question (`viewVersion`, view.ts): one indexed read, asked only here.
 */
export function viewModeOn(project: { metadata?: unknown }): boolean {
  return resolveFeatureFlag(project.metadata, 'path_access') && pathAccessSeeded(project.metadata);
}
