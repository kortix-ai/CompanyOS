/**
 * The compiled config of a `path_access` session outside the release
 * (Drive-style Access Plan A5.1, gap G1): the box env
 * (`KORTIX_COMPILED_AGENT_CONFIG`), the hot push after a save, and the etag a
 * reload compares. It is the release's own compile (`compileViewGovernance`,
 * builder.ts), so the box never carries a second, wider copy (trap T22).
 *
 * Loaded only with `path_access` on (`sessionGovernance`,
 * projects/lib/session-governance.ts): flag off, nothing here runs.
 */
import type { GitBackedProject } from '../projects/surface';
import { loadAgentRosterAtCommit } from './agent-roster';
import { buildConfigRelease, compileViewGovernance, EMPTY_GOVERNANCE, type ConfigRelease } from './builder';
import { isViewVariant, VIEW_OF_OWNER } from './release-tree';
import { resolveSessionReleaseAgent, viewVariantFor } from './session-agent';
import { loadConfigView, pathAccessVersion, type ConfigView } from './view';

type CompileRead = Parameters<typeof compileViewGovernance>[4];

/**
 * The compiled config of the session's view at `ref`, or undefined when the
 * session takes today's compile: the config volume does not serve the
 * workspace, or the session runs My Kortix.
 *
 * The agent is resolved as the descriptor route resolves it
 * (`resolveSessionReleaseAgent`). An agent the manifest dropped gets the
 * empty config here: only the route re-points a session, after its owner's
 * check, and the box takes the re-pointed agent's config from the release.
 * `owner` is read only for a workspace that declares no agents (`view:*`).
 */
export async function viewSessionGovernance(
  project: GitBackedProject & { metadata?: unknown },
  session: { agentName: string | null; owner: () => Promise<string | null> },
  ref: string | null | undefined,
  read?: CompileRead,
): Promise<string | null | undefined> {
  const version = await pathAccessVersion(project, ref);
  if (!version) return undefined;
  const roster = await loadAgentRosterAtCommit(project, version);
  const decision = resolveSessionReleaseAgent(session.agentName, roster);
  const variant = viewVariantFor(decision.kind === 'declared' ? decision.agent : null, roster);
  if (variant === 'mykortix') return undefined;
  if (!isViewVariant(variant)) return EMPTY_GOVERNANCE;
  const view = variant === VIEW_OF_OWNER ? await loadConfigView(project, variant, await session.owner()) : null;
  // `view:*` without its owner's view ships the empty config, never the whole compile.
  if (variant === VIEW_OF_OWNER && !view) return EMPTY_GOVERNANCE;
  return compileViewGovernance(project, ref?.trim() || version, variant, view, read);
}

/**
 * The release of a `path_access` session's view at config volume version
 * `version`, its variant and its view; null when the session gets no view
 * (My Kortix, no usable agent, a view that did not load). The archive route's
 * check (gap G3, trap T25): a box downloads only the tree of its own view.
 * The agent is the session's stored one: the descriptor route persists a
 * re-point before the box asks for the archive.
 */
export async function sessionViewRelease(
  project: GitBackedProject & { metadata?: unknown },
  session: { agentName: string | null; createdBy: string | null },
  version: string,
): Promise<{ release: ConfigRelease; variant: `view:${string}`; view: ConfigView } | null> {
  const roster = await loadAgentRosterAtCommit(project, version);
  const decision = resolveSessionReleaseAgent(session.agentName, roster);
  const variant = viewVariantFor(decision.kind === 'declared' ? decision.agent : null, roster);
  if (!isViewVariant(variant)) return null;
  const view = await loadConfigView(project, variant, session.createdBy);
  if (!view) return null;
  return { release: await buildConfigRelease(project, version, variant, { view }), variant, view };
}
