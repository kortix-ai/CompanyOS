/**
 * A session's view of its workspace's config with `path_access` on
 * (Drive-style Access Plan A5.1).
 *
 * view(session, version) = U ∪ R:
 * - U, the use set: the files the session agent's own compile uses (its
 *   granted skills, its allowed tool modules, local pi packages, the root
 *   `AGENTS.md` / `CLAUDE.md`): today's `agent:<name>` file set. It ships
 *   whatever the agent's read level is ({@link VIEW_SHIPS_USE_SET}).
 * - R, the read set: every file of the version the principal reads at read
 *   or above (`configAccessLevel`, iam/path-access.ts).
 *
 * The principal is the session's agent (AD12: the person who launched it is
 * no input). In a workspace that declares no agents it is the session's
 * owner, capped at read (`view:*`). My Kortix keeps `mykortix`: no file.
 *
 * {@link loadConfigView} reads the facts once per (project, principal): the
 * config grants that reach the principal, the seed marker, the agent's
 * allowed actions. The view's `key` hashes them, so two principals with
 * equal facts share one key, and a view key in a release cache key keeps a
 * release of an old view from serving a new one (trap T24). The builder
 * filters once per (version, view key): sessions of one agent share a build,
 * and views with equal files share one archive (one tree id).
 *
 * Flag off (`path_access` off, or git serves the workspace): nothing here
 * runs. Every caller asks {@link pathAccessOn} first, which reads the flag
 * from the project row's metadata with no query.
 */
import { createHash } from 'node:crypto';
import { serviceAccounts } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { AGENT_FILES_DIR } from '@kortix/manifest-schema';
import { and, eq } from 'drizzle-orm';
import { grantReaches, type FolderGrant, type FolderSubject } from '../drives/folders';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { resolvePrincipal } from '../iam/authorize';
import {
  configAccessLevel,
  grantLevel,
  listConfigGrants,
  pathLevelAtLeast,
  treePath,
  type ConfigAccessFacts,
  type PathLevel,
} from '../iam/path-access';
import { servedConfigVolumeHead, VOLUME_VERSION_ID } from '../projects/surface';
import { db } from '../shared/db';
import { ttlMemo } from '../shared/ttl-memo';
import { projectsView } from '../workspaces/rows';
import { VIEW_OF_OWNER, type ConfigReleaseVariant } from './release-tree';

export { VIEW_OF_OWNER };

// ─── Open user decisions (A5 design §8): one named switch each ─────────────

/**
 * OQ1 / AD31: an agent's own skills, tools and root `AGENTS.md` (the use set
 * U) ship in its view even where its read level is none. Today's `agent:`
 * release ships them, and changing an agent's skill or tool lines already
 * needs manage (AD13). False: the view is R alone (trap T29: a seeded agent
 * without `project.file.read` then loses its own skills).
 */
export const VIEW_SHIPS_USE_SET = true;

/**
 * OQ2 / AD32: the agent of a `path_access` session never changes. A prompt
 * or a request that switches it to another agent is refused
 * `409 agent_switch_needs_new_session` ({@link viewAgentSwitchRefusal}): the
 * box holds this agent's view, and the other agent's would need a
 * convergence before the turn (per-agent release work, D1). The sites: the
 * prompt route, `PUT …/sessions/:id/agent`, and every turn start the sandbox
 * proxy forwards (every prompt delivery passes it). The descriptor route
 * re-points no session, and a session bound to `default` never follows the
 * project default (`viewSessionAgent`, session-agent.ts). False: the switch
 * runs on this box's view (trap T27).
 */
export const AGENT_SWITCH_NEEDS_NEW_SESSION = true;

/** The refusal code of {@link AGENT_SWITCH_NEEDS_NEW_SESSION}. A prompt delivery that gets it fails, never retries. */
export const AGENT_SWITCH_NEEDS_NEW_SESSION_CODE = 'agent_switch_needs_new_session';

/**
 * OQ3 / AD33: a `path_access` session gets repository access (its git clone,
 * the Git proxy, the repository routes) only when its agent reads the whole
 * config tree: `/Agents`, `/Skills` and `/Config` at read or above
 * ({@link viewReadsWholeConfig}). Otherwise it runs without a clone and reads
 * non-config files through `/Project`. False: repository access is decided
 * as with the flag off (trap T28: the clone bypasses the view).
 */
export const CLONE_NEEDS_WHOLE_CONFIG_READ = true;

// ─── The flag ──────────────────────────────────────────────────────────────

/** A project as the view reads it: its row's `metadata` decides the flag with no query. */
export interface ViewProject {
  projectId: string;
  manifestPath?: string | null;
  metadata?: unknown;
}

/**
 * `path_access` resolves on for the project row (pure: the row's metadata).
 * Only a workspace its config volume serves runs the view: callers that do
 * not know it yet ask {@link pathAccessVersion}.
 */
export function pathAccessOn(project: Pick<ViewProject, 'metadata'>): boolean {
  return resolveFeatureFlag(project.metadata, 'path_access');
}

/**
 * The config volume version a `path_access` session's view is built from,
 * or null when the flag is off for the workspace (no query) or git serves it
 * (one indexed read). `ref`: a pin (`vc_…`, the version a session was
 * created at) wins over the head.
 */
export async function pathAccessVersion(project: ViewProject, ref?: string | null): Promise<string | null> {
  if (!pathAccessOn(project)) return null;
  const head = await servedConfigVolumeHead(project);
  if (!head) return null;
  return ref && VOLUME_VERSION_ID.test(ref) ? ref : head;
}

// ─── The view ──────────────────────────────────────────────────────────────

/** Whose view: an agent, or the owner of a session in a workspace with no agents (capped at read). */
export type ViewPrincipal = { kind: 'agent'; agent: string } | { kind: 'owner'; userId: string | null };

/** What decides a view. Pure data: {@link viewOf} makes the view of it. */
export interface ConfigViewFacts {
  /** The root manifest path (`kortix.yaml`, or `config/kortix.yaml`). */
  root: string;
  principal: ViewPrincipal;
  /** The workspace was seeded (PR6b): an agent's level is its grants alone. */
  seeded: boolean;
  /** The config write actions the principal holds (IAM's answer). */
  writes: ReadonlySet<string>;
  /** The config grants that reach the principal. */
  grants: readonly FolderGrant[];
}

/** One principal's view of the config. */
export interface ConfigView {
  /** sha256 of the facts ({@link viewKey}): equal keys, equal views. */
  key: string;
  /** `agent:<name>` or `owner:<user id>`. */
  principal: string;
  /** May the principal read config path `path` (repository-relative)? */
  readable: (path: string) => boolean;
}

function principalId(principal: ViewPrincipal): string {
  return principal.kind === 'agent' ? `agent:${principal.agent}` : `owner:${principal.userId ?? ''}`;
}

/**
 * The view key: sha256 of (root, principal, seeded, the sorted (path, level)
 * of the grants, the sorted allowed actions). Stable: the order the grants
 * were read in, and who made them, change nothing.
 */
export function viewKey(facts: ConfigViewFacts): string {
  const grants = [...new Set(facts.grants.map((g) => `${g.path}\0${g.level}`))].sort();
  const writes = [...facts.writes].sort();
  return createHash('sha256')
    .update(JSON.stringify([facts.root, principalId(facts.principal), facts.seeded, grants, writes]))
    .digest('hex');
}

/**
 * The principal's level at config path `path`. A seeded agent's level is
 * its grants alone (a2 §1: grants only, once seeded); any other principal's
 * is the best of its rule and its grants (`configAccessLevel`). The owner of
 * a workspace with no agents resolves as a person (the borrowed kind), whose
 * cap at read only lowers write and manage.
 */
function levelOf(facts: ConfigViewFacts, access: ConfigAccessFacts, path: string): PathLevel {
  if (facts.principal.kind === 'agent' && facts.seeded) return grantLevel(facts.grants, treePath(path, facts.root));
  return configAccessLevel(path, { writes: facts.writes, hidden: null }, access);
}

/** The view of `facts`. Pure. */
export function viewOf(facts: ConfigViewFacts): ConfigView {
  const access: ConfigAccessFacts = { kind: facts.principal.kind === 'agent' ? 'agent' : 'borrowed', root: facts.root, grants: facts.grants };
  return {
    key: viewKey(facts),
    principal: principalId(facts.principal),
    readable: (path) => pathLevelAtLeast(levelOf(facts, access, path), 'read'),
  };
}

/**
 * Config paths that stand for the three top folders of the config tree: a
 * rule is per folder, and a grant on a path below a folder covers none of
 * them. Their names match no real file (`.` names no agent or skill).
 */
function wholeTreeProbes(root: string): string[] {
  const dir = root.slice(0, root.lastIndexOf('/') + 1);
  return [`${dir}${AGENT_FILES_DIR}/.view-probe.yaml`, 'skills/.view-probe', '.view-probe'];
}

/** The view reads `/Agents`, `/Skills` and `/Config` at read or above (OQ3). */
export function viewReadsWholeConfig(view: ConfigView, root: string): boolean {
  return wholeTreeProbes(root).every((probe) => view.readable(probe));
}

// ─── Loading ───────────────────────────────────────────────────────────────

/** The facts of an agent that PR6b's helpers answer. */
export interface AgentViewFacts {
  seeded: boolean;
  writes: ReadonlySet<string>;
}

// replica-local: an immutable empty constant, never written.
const NO_WRITES: ReadonlySet<string> = new Set();

/**
 * The seed marker and the allowed actions of agent `agent` (the one seam
 * PR6b's helpers replace).
 *
 * - `seeded`: the project metadata holds the seed marker `path_access_seed`
 *   (the seed writes it after the seed rows, a2 §3). Until PR6b nothing
 *   writes it, so every workspace answers false.
 * - `writes`: the config write actions the agent holds (authorize step 5a,
 *   list ∩ ceiling, without a token: PR6b's helper). Until then none: PR3's
 *   rule (`agentRule`) answers read or above at every path whatever the agent
 *   holds, so R does not depend on them; only the key would.
 */
export async function agentViewFacts(project: ViewProject, _agent: string): Promise<AgentViewFacts> {
  const marker = (project.metadata as { path_access_seed?: unknown } | null | undefined)?.path_access_seed;
  return { seeded: marker !== null && typeof marker === 'object', writes: NO_WRITES };
}

/** The service account of agent `agent` in `projectId`, when one exists (a grant to the agent made it). */
async function agentServiceAccount(projectId: string, agent: string): Promise<string | null> {
  const [row] = await db
    .select({ id: serviceAccounts.serviceAccountId })
    .from(serviceAccounts)
    .where(and(eq(serviceAccounts.projectId, projectId), eq(serviceAccounts.agentName, agent)))
    .limit(1);
  return row?.id ?? null;
}

/** The teams of `userId` in the project's account; read only when a grant names a team. */
async function ownerTeams(projectId: string, userId: string): Promise<Set<string>> {
  const [row] = await db.select({ accountId: projectsView.accountId }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return new Set();
  const record = await resolvePrincipal({ type: 'user', id: userId }, row.accountId).catch(() => null);
  return new Set(record?.groupIds ?? []);
}

/**
 * The config grants of `projectId` that reach `principal`: an agent's
 * reach its service account (`drives/service.ts` `agentServiceAccountId`),
 * an owner's reach them and their teams. One indexed read of the project's
 * config grants; the service account or the teams only when a grant could
 * reach them.
 */
async function reachingGrants(projectId: string, principal: ViewPrincipal): Promise<FolderGrant[]> {
  const grants = await listConfigGrants(projectId);
  if (grants.length === 0) return [];
  let subject: Pick<FolderSubject, 'userId' | 'groupIds' | 'agentId'>;
  if (principal.kind === 'agent') {
    if (!grants.some((g) => g.principalType === 'agent')) return [];
    subject = { agentId: await agentServiceAccount(projectId, principal.agent) };
  } else {
    if (!principal.userId) return [];
    const teams = grants.some((g) => g.principalType === 'group') ? await ownerTeams(projectId, principal.userId) : new Set<string>();
    subject = { userId: principal.userId, groupIds: teams };
  }
  return grants.filter((g) => grantReaches(g, subject));
}

/**
 * The grants per (project, principal) for 60 s: one read per project per
 * minute on a hot path (the descriptor route, the turn gate). PR7c busts it
 * with the desired release on a grant change ({@link invalidateConfigViews}).
 */
const VIEW_GRANTS_TTL_MS = 60_000;
const grantsMemo = ttlMemo({
  ttlMs: VIEW_GRANTS_TTL_MS,
  keyFn: (projectId: string, principal: ViewPrincipal) => `${projectId}\0${principalId(principal)}`,
  loader: reachingGrants,
  maxEntries: 5_000,
});

/** Drop every memoized view of `projectId` in this process. */
export function invalidateConfigViews(projectId: string): void {
  grantsMemo.invalidateByPrefix(`${projectId}\0`);
}

export function __clearConfigViewsForTests(): void {
  grantsMemo.clear();
}

/** The principal of a view variant; null for any other variant. */
export function viewPrincipalOf(variant: ConfigReleaseVariant, owner: string | null): ViewPrincipal | null {
  if (!variant.startsWith('view:')) return null;
  return variant === VIEW_OF_OWNER ? { kind: 'owner', userId: owner } : { kind: 'agent', agent: variant.slice('view:'.length) };
}

/**
 * The view of the principal of `variant` (a `view:` variant; `owner` is the
 * session owner, the principal of `view:*`), or null when `path_access` is
 * off for the project or the variant is no view. The caller knows the
 * config volume serves the workspace.
 */
export async function loadConfigView(project: ViewProject, variant: ConfigReleaseVariant, owner: string | null): Promise<ConfigView | null> {
  const principal = viewPrincipalOf(variant, owner);
  if (!principal || !pathAccessOn(project)) return null;
  const [grants, facts] = await Promise.all([
    grantsMemo(project.projectId, principal),
    principal.kind === 'agent' ? agentViewFacts(project, principal.agent) : Promise.resolve({ seeded: false, writes: NO_WRITES }),
  ]);
  return viewOf({ root: project.manifestPath ?? 'kortix.yaml', principal, seeded: facts.seeded, writes: facts.writes, grants });
}

/**
 * A key that moves whenever a view a session of agent `agentName` and owner
 * `owner` may get moves: its agent's view (none for `default`) and its
 * owner's (`view:*`). For a
 * cache keyed before the session's variant is known: the turn gate's desired
 * release memo (trap T24). Null with the flag off (no query).
 */
export async function sessionViewsKey(project: ViewProject, agentName: string | null, owner: string | null): Promise<string | null> {
  if (!pathAccessOn(project)) return null;
  // A session bound to `default` gets no agent's view (`viewSessionAgent`): only its owner's can apply.
  const agent = namedAgent(agentName);
  const views = await Promise.all([agent ? loadConfigView(project, `view:${agent}`, owner) : null, loadConfigView(project, VIEW_OF_OWNER, owner)]);
  return views.map((view) => view?.key ?? '-').join(':');
}

// ─── OQ2: an agent switch inside a path_access session ─────────────────────

/** `default` and blank name no agent: the session's own runs (`namedAgent`, projects/lib/agent-access.ts). */
function namedAgent(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name !== 'default' ? name : null;
}

/**
 * The refusal of a request that switches a `path_access` session to another
 * agent ({@link AGENT_SWITCH_NEEDS_NEW_SESSION}), or null. A request that
 * names its session's own agent, `default`, or none is no switch. A session
 * bound to `default` or to My Kortix has no agent's view to keep. A
 * workspace with the flag off, or one git serves, answers null (no query
 * while the flag is off).
 */
export async function viewAgentSwitchRefusal(
  project: ViewProject,
  sessionAgent: string | null,
  requested: unknown,
): Promise<{ error: string; code: typeof AGENT_SWITCH_NEEDS_NEW_SESSION_CODE } | null> {
  if (!AGENT_SWITCH_NEEDS_NEW_SESSION) return null;
  const next = namedAgent(requested);
  const current = namedAgent(sessionAgent);
  if (!next || !current || next === current || isMyKortixAgentName(current)) return null;
  if (!(await pathAccessVersion(project))) return null;
  return {
    error: `This session runs the agent "${current}" with its own view of the config. Start a new session to run "${next}".`,
    code: AGENT_SWITCH_NEEDS_NEW_SESSION_CODE,
  };
}
