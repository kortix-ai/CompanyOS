/**
 * Path access (Drive-style Access Plan A0.2): the one answer to "what may this
 * principal do at this path", for a workspace's config and for its Files.
 *
 * A request loads the principal's facts once ({@link PathFacts}), and
 * {@link pathLevel} then answers any number of paths with no further read:
 * - config: the write actions IAM grants, of those the request asks
 *   ({@link loadConfigWriteFacts}), and the agent and skill read scope
 *   (built by projects/lib/project-resources.ts);
 * - Files: the folder grants and the subject (`driveSubjectFor`,
 *   drives/service.ts), the `/Project` grant included.
 * The levels: none < read < write < manage.
 *
 * Today's rules, unchanged (this module reads no flag):
 * - Config write: a path in `agents/` needs `project.agent.write`, one in
 *   `skills/` `project.skill.write`, every other config path
 *   `project.file.write` ({@link configWriteAction}); a file named as a
 *   folder takes that folder's action. A remove in `skills/` also needs
 *   write on `agents`: it edits the agents that name the skill
 *   ({@link configWriteTargets}).
 * - Config read: a file of an agent or a skill that IAM closes to the
 *   principal is none; every other path is read (the route asked its read
 *   right first). Config has no manage.
 * - Files: the folder rules of drives/folders.ts. An admin manages every
 *   folder but the reserved ones, a grant covers its folder and everything
 *   below it, a person's and a private channel's folder take only their own
 *   grants, and `/Project` takes only the grant Kortix computes
 *   ({@link projectFolderLevelOf} for a person).
 *
 * Out of scope: the sections of the root manifest (change-request-policy.ts,
 * decision AD21). Apply-change exempts the manifest files from the path rule
 * and checks their sections there.
 *
 * The decision points that ask this module: apply-change check 2
 * (projects/config-source/apply-change.ts), the resource denier
 * (projects/lib/project-resources.ts), `folderAccess` (drives/folders.ts)
 * and a person's `/Project` level (drives/project-folder.ts).
 *
 * Config with `path_access` on (Drive-style Access Plan A2.2, parity): facts
 * with an `access` block ({@link ConfigAccessFacts}) answer through the
 * Drive-style resolver. A config path has a tree path ({@link treePath}:
 * `/Agents/<n>.yaml`, `/Skills/…`, `/Config/…`). Its level is the best of
 * the principal's rule and the config grants that reach it
 * ({@link listConfigGrants}, `object_type = 'config'`, never `folder`). The
 * rule is today's answer: write when IAM grants the path's write action
 * (for an agent: its list ∩ ceiling), manage for an agent file with
 * `project.agent.write`, else read ({@link roleRule}, {@link agentRule}). So
 * with no grant stored, every answer equals today's. Facts without `access`
 * answer by today's rule, unchanged.
 *
 * The write decision with `path_access` on (Drive-style Access Plan A3.1,
 * A3.2, A7.1, A2.4: PR4). The level, not today's check 2 and hold rule,
 * decides between a save and a suggestion ({@link writeLevel},
 * {@link decideWrite}):
 * - every changed path takes its level, an agent file
 *   (`agents/<n>.yaml` beside the root, `/Agents/<n>.yaml`) included; a
 *   path under `/Agents` asks `project.agent.write` by its tree path
 *   ({@link ruleWriteAction}), also beside a root in a folder;
 * - the root manifest and an imported non-agent file take section rights
 *   only ({@link sectionFileLevel}, decision AD29);
 * - an agent's live rule writes only when it may automerge (T3), and a
 *   borrowed session is capped at read ({@link BORROWED_CONFIG_LEVEL_CAP},
 *   AD26);
 * - a change to an agent's permission lines ({@link AGENT_PERMISSION_LINES})
 *   needs manage on that agent file (AD13, {@link agentPermissionLinesChanged});
 * - agent X writes agent file B only when X holds at least B: B's grant at
 *   the base adds nothing X lacks (`findGrantEscalation`), and X holds B's
 *   level on every config path B has a grant on (AD20, AD28,
 *   {@link agentHoldsAgent}); else X's level there is read;
 * - a held change is accepted by a person with
 *   {@link SUGGESTION_ACCEPT_LEVEL} on every changed path; a session never
 *   accepts one (AD17).
 * A route's config write gate asks {@link configRouteGateActions} and
 * {@link routeReadLevel}: with the flag on, read on the target is enough to
 * suggest; the save decides.
 */
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import { iamRoles, roleAssignments, type AgentGrant } from '@kortix/db';
import { AGENT_FILES_DIR, parseManifestText } from '@kortix/manifest-schema';
import {
  adminReaches,
  type FolderGrant,
  type FolderLevel,
  type FolderSubject,
  grantCounts,
  grantCovers,
  grantReaches,
  maxFolderAccess,
  NO_PRIVATE_CHANNEL_FOLDERS,
  pathWithinFolder,
} from '../drives/folders';
import { type ConfigFolder, configFolderOf, configRelativePath } from '../shared/config-folders';
import { db } from '../shared/db';
import type { TokenBinding } from '../types';
import { PROJECT_ACTIONS } from './actions';
import { actingTokenBinding, type Actor, type Credential } from './actor';
import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { authorize, resolvePrincipal, type Verdict } from './authorize';
import { findGrantEscalation } from './grant-escalation';
import { objectGrantScoped } from './workspace-scope';

export type PathLevel = 'none' | 'read' | 'write' | 'manage';

/** The config of a workspace (its config volume, or its repository) or its Files (the project drive). */
export type PathStore = 'config' | 'files';

const RANK: Record<PathLevel, number> = { none: 0, read: 1, write: 2, manage: 3 };

export function pathLevelAtLeast(have: PathLevel, need: Exclude<PathLevel, 'none'>): boolean {
  return RANK[have] >= RANK[need];
}

/** The project action that writes a config path. */
export type ConfigWriteAction =
  | typeof PROJECT_ACTIONS.PROJECT_AGENT_WRITE
  | typeof PROJECT_ACTIONS.PROJECT_SKILL_WRITE
  | typeof PROJECT_ACTIONS.PROJECT_FILE_WRITE;

/**
 * The action that writes a file in each fixed config folder, as the direct
 * routes assert it. Keyed by `CONFIG_FOLDERS` (shared/config-folders.ts): a
 * folder added there does not compile until it has its action here.
 */
const CONFIG_FOLDER_WRITE: Record<ConfigFolder, ConfigWriteAction> = {
  // The agent config route.
  agents: PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
  // The skills route.
  skills: PROJECT_ACTIONS.PROJECT_SKILL_WRITE,
  // The files route.
  workflows: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  tools: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  evals: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  prompts: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  commands: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  connectors: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  triggers: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  'harnesses/opencode': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  '.kortix/opencode': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
};

/** The action that writes `path` in the config: its fixed folder's, else `project.file.write` (the files route). */
export function configWriteAction(path: string): ConfigWriteAction {
  const folder = configFolderOf(path);
  return folder ? CONFIG_FOLDER_WRITE[folder] : PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}

/**
 * The config paths a principal must hold at write to write or remove
 * `path`: the path itself; for a remove in `skills/` also `agents`, because
 * the skills route's remove edits the agents that name the skill.
 */
export function configWriteTargets(path: string, op: 'write' | 'remove'): string[] {
  return op === 'remove' && configFolderOf(path) === 'skills' ? [path, 'agents'] : [path];
}

/** One principal's config facts for one request. */
export interface ConfigPathFacts {
  /** The config write actions IAM grants the principal, of those the request asked. An action not asked counts as not held. */
  writes: ReadonlySet<string>;
  /**
   * True for a path the agent and skill read scope hides: a file of an agent
   * or a skill IAM closes to the principal. Null: it hides no path (the scope
   * does not apply to the principal, or the decision point applies none:
   * apply-change today, whose routes hide agents and skills by name).
   */
  hidden: ((path: string) => boolean) | null;
  /**
   * `path_access` on, and the config volume serves the workspace: the
   * Drive-style resolver answers ({@link configAccessLevel}). Absent: today's
   * rule.
   */
  access?: ConfigAccessFacts;
}

/** One principal's Files facts for one request: what `driveSubjectFor` loads. */
export interface FilesPathFacts {
  grants: readonly FolderGrant[];
  subject: FolderSubject;
}

/** One principal's facts for one request, per store. A store with no facts answers none. */
export interface PathFacts {
  config?: ConfigPathFacts;
  files?: FilesPathFacts;
}

// replica-local: an immutable empty constant, never written.
export const NO_CONFIG_WRITES: ReadonlySet<string> = new Set();

/** What the principal of `facts` may do at `path` in `store`. Pure: it reads nothing. */
export function pathLevel(facts: PathFacts, store: PathStore, path: string): PathLevel {
  if (store === 'files') return facts.files ? filesLevel(path, facts.files) : 'none';
  return facts.config ? configLevel(path, facts.config) : 'none';
}

function configLevel(path: string, facts: ConfigPathFacts): PathLevel {
  if (facts.access) return configAccessLevel(path, facts, facts.access);
  if (facts.hidden?.(path)) return 'none';
  if (facts.writes.size === 0) return 'read';
  return facts.writes.has(configWriteAction(path)) ? 'write' : 'read';
}

function filesLevel(path: string, { grants, subject }: FilesPathFacts): PathLevel {
  const channels = subject.privateChannelFolders ?? NO_PRIVATE_CHANNEL_FOLDERS;
  let best: PathLevel = subject.admin && adminReaches(path, channels, subject) ? 'manage' : 'none';
  for (const g of grants) {
    if (best === 'manage') break;
    if (grantCounts(g, subject.projectFolderMade) && grantCovers(g.path, path, channels) && grantReaches(g, subject)) best = maxFolderAccess(best, g.level);
  }
  return best;
}

/**
 * The config write facts of a change: asks IAM (`ask`: `authorize` on the
 * project) for the write action of each of `targets`, in order and once
 * each, and stops at the first refusal, as the direct routes stop. An action
 * after it is not asked and counts as not held. `verdicts` keeps each answer
 * for the refusal's reason. The facts hold no read scope.
 */
export async function loadConfigWriteFacts(
  targets: readonly string[],
  ask: (action: ConfigWriteAction) => Promise<Verdict>,
): Promise<{ facts: ConfigPathFacts; verdicts: ReadonlyMap<string, Verdict> }> {
  const verdicts = new Map<string, Verdict>();
  const writes = new Set<string>();
  for (const path of targets) {
    const action = configWriteAction(path);
    if (verdicts.has(action)) continue;
    const verdict = await ask(action);
    verdicts.set(action, verdict);
    if (!verdict.allowed) break;
    writes.add(action);
  }
  return { facts: { writes, hidden: null }, verdicts };
}

// ─── Config with path_access on (Drive-style Access Plan A2.2) ─────────────

/**
 * Who a config write is decided for while `path_access` is on:
 * - `person`: a browser login, an OAuth token, a PAT with no session, Kortix
 *   itself (it writes as the account's earliest owner);
 * - `service_account`: a `kortix_sa_` bearer, and a bot key (a workspace key
 *   of a service account, with no governed agent grant);
 * - `agent`: a governed agent session or an agent key: it acts as its agent
 *   (its list ∩ ceiling, `authorize` step 5a);
 * - `borrowed`: a session that acts as the person who starts it (My Kortix,
 *   a session of a workspace with no agents). It resolves as that person; its
 *   cap at read comes with the write decision (A3).
 */
export type ConfigPrincipalKind = 'person' | 'service_account' | 'agent' | 'borrowed';

/**
 * The kind of the principal behind `credential`. `binding`: the PAT's token
 * row (`actingTokenBinding`); a PAT bound to a session or an agent grant is a
 * session (`isAgentSessionToken`). A sandbox token has no IAM identity: a
 * person whom IAM refuses every action.
 */
export function configPrincipalKind(credential: Credential, binding: Pick<TokenBinding, 'sessionId' | 'agentGrant'> | null): ConfigPrincipalKind {
  switch (credential.kind) {
    case 'service_account':
      return 'service_account';
    case 'agent_session':
      if (credential.agentPrincipal) return 'agent';
      return credential.serviceAccountKey ? 'service_account' : 'borrowed';
    case 'pat':
      return binding && (binding.sessionId != null || binding.agentGrant != null) ? 'borrowed' : 'person';
    default:
      return 'person';
  }
}

/** The top folders of the config tree. */
const CONFIG_TREE = { agents: '/Agents', skills: '/Skills', config: '/Config' } as const;

/** An agent file's name: one file of the agent folder, `<name>.yaml` or `.yml` (`agentFileIssues`, manifest-schema). */
const AGENT_FILE_NAME = /^[^/]+\.ya?ml$/i;

/**
 * The tree path of config path `configPath`, for a root manifest at `root`
 * (`kortix.yaml`, or `config/kortix.yaml`): a file of the agent folder beside
 * the root (`agents/<n>.yaml`) is `/Agents/<n>.yaml`; a path in the `skills`
 * config folder is `/Skills/<rest>` (a file named `skills`: `/Skills`); any
 * other path is `/Config/<path>`, the root and the agent folder's other files
 * included.
 */
export function treePath(configPath: string, root: string): string {
  const path = configRelativePath(configPath) ?? configPath;
  const agents = `${root.slice(0, root.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}/`;
  if (path.startsWith(agents) && AGENT_FILE_NAME.test(path.slice(agents.length))) return `${CONFIG_TREE.agents}/${path.slice(agents.length)}`;
  if (configFolderOf(path) === 'skills') return path === 'skills' ? CONFIG_TREE.skills : `${CONFIG_TREE.skills}/${path.slice('skills/'.length)}`;
  return `${CONFIG_TREE.config}/${path}`;
}

/** What a principal may do, as IAM answers it for this request: `authorize` of each config write action asked. */
export type ConfigMay = (action: ConfigWriteAction) => boolean;

/**
 * A person's or a service account's level at a config path from its role
 * (live, per request, never stored). It equals today's check 2: write when
 * IAM grants the action that writes the path today
 * ({@link configWriteAction} of the config path), manage for an agent file
 * (`/Agents`) with `project.agent.write`, else read. Below write it answers
 * read: the read terms (`project.file.read`, the usable agents and skills)
 * decide no write and come with the read scope (A4).
 */
export function roleRule(may: ConfigMay, configPath: string, tree: string): PathLevel {
  return liveRule(may, configPath, tree);
}

/**
 * An agent's level at a config path while no seeded grant decides it (the
 * live agent rule): the same as {@link roleRule}, where `may` is IAM's answer
 * for the agent, its list ∩ ceiling. The automerge term joins it with the
 * write decision (A3); the seed (A2.3) freezes it into grants.
 */
export function agentRule(may: ConfigMay, configPath: string, tree: string): PathLevel {
  return liveRule(may, configPath, tree);
}

function liveRule(may: ConfigMay, configPath: string, tree: string): PathLevel {
  const action = configWriteAction(configPath);
  if (!may(action)) return 'read';
  return action === PROJECT_ACTIONS.PROJECT_AGENT_WRITE && pathWithinFolder(tree, CONFIG_TREE.agents) ? 'manage' : 'write';
}

/**
 * The best level of `grants` at tree path `tree`: a grant covers its path
 * and everything below it (`pathWithinFolder`); a grant on a file covers that
 * file alone. None: no grant covers it.
 */
export function grantLevel(grants: readonly Pick<FolderGrant, 'path' | 'level'>[], tree: string): PathLevel {
  let best: PathLevel = 'none';
  for (const g of grants) if (RANK[g.level] > RANK[best] && pathWithinFolder(tree, g.path)) best = g.level;
  return best;
}

/** The config facts of one principal with `path_access` on: loaded once per request. */
export interface ConfigAccessFacts {
  kind: ConfigPrincipalKind;
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  /** The config grants that reach the principal ({@link loadConfigPrincipal}). */
  grants: readonly FolderGrant[];
  /** Every config grant of the project, to whomever (AD28 reads another agent's). Absent: the caller read none. */
  projectGrants?: readonly FolderGrant[];
}

/**
 * The level at config path `path` with `path_access` on: the best of the
 * principal's rule (an agent's live rule, else its role's; a borrowed
 * session's is its person's) and its config grants. A path the read scope
 * hides (`hidden`) takes no rule; a grant still opens it.
 */
export function configAccessLevel(path: string, facts: Pick<ConfigPathFacts, 'writes' | 'hidden'>, access: ConfigAccessFacts): PathLevel {
  const tree = treePath(path, access.root);
  const may: ConfigMay = (action) => facts.writes.has(action);
  const rule = facts.hidden?.(path) ? 'none' : access.kind === 'agent' ? agentRule(may, path, tree) : roleRule(may, path, tree);
  const granted = grantLevel(access.grants, tree);
  return RANK[granted] > RANK[rule] ? granted : rule;
}

/**
 * {@link loadConfigWriteFacts} with `path_access` on: asks IAM each path's
 * write action once, in the order of `targets`, and stops at the first path
 * below write by {@link configAccessLevel} (rule and grants). With no grant,
 * it asks what today's load asks and stops where it stops.
 */
export async function loadConfigAccessFacts(
  targets: readonly string[],
  ask: (action: ConfigWriteAction) => Promise<Verdict>,
  access: ConfigAccessFacts,
): Promise<{ facts: ConfigPathFacts; verdicts: ReadonlyMap<string, Verdict> }> {
  const verdicts = new Map<string, Verdict>();
  const writes = new Set<string>();
  const facts: ConfigPathFacts = { writes, hidden: null, access };
  for (const path of targets) {
    const action = configWriteAction(path);
    if (!verdicts.has(action)) {
      const verdict = await ask(action);
      verdicts.set(action, verdict);
      if (verdict.allowed) writes.add(action);
    }
    if (!pathLevelAtLeast(configAccessLevel(path, facts, access), 'write')) break;
  }
  return { facts, verdicts };
}

const LEVEL_BY_ROLE: Record<string, FolderLevel> = { 'folder-reader': 'read', 'folder-writer': 'write', 'folder-manager': 'manage' };

/**
 * Every live config grant of a project: `kortix.role_assignments` rows with
 * `object_type = 'config'` and a tree path as the object id, at the levels of
 * the folder roles. Never a `folder` row: those are the Files grants, which
 * mounts, Drive listings and search read. A grant to a person or a team
 * counts here, unlike in Files.
 */
export async function listConfigGrants(projectId: string): Promise<FolderGrant[]> {
  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      principalType: roleAssignments.principalType,
      principalId: roleAssignments.principalId,
      objectId: roleAssignments.objectId,
      source: roleAssignments.source,
      roleKey: iamRoles.key,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        objectGrantScoped(),
        eq(roleAssignments.scopeId, projectId),
        eq(roleAssignments.objectType, 'config'),
        isNull(iamRoles.accountId),
        or(isNull(roleAssignments.expiresAt), sql`${roleAssignments.expiresAt} > now()`),
      ),
    )
    .orderBy(asc(roleAssignments.createdAt));
  return rows.flatMap((r) => {
    const level = LEVEL_BY_ROLE[r.roleKey];
    const principalType = r.principalType === 'service_account' ? 'agent' : r.principalType === 'user' || r.principalType === 'group' ? r.principalType : null;
    if (!level || !r.objectId || !principalType) return [];
    return [{ grantId: r.assignmentId, path: r.objectId, level, principalType, principalId: r.principalId, source: r.source }];
  });
}

/**
 * The principal of `actor` with `path_access` on, and the config grants of
 * `projectId` that reach it: a person's (a borrowed session's person) to
 * them and to their teams, an agent's or a service account's to its service
 * account. Reads the project's config grants once; the token row (a PAT) and
 * the person's teams (only when a grant names a team) come from IAM's memos.
 */
export async function loadConfigPrincipal(actor: Actor, projectId: string): Promise<Omit<ConfigAccessFacts, 'root'>> {
  const credential = actor.credential;
  const binding = credential.kind === 'pat' ? (await actingTokenBinding(actor)).binding : null;
  const kind = configPrincipalKind(credential, binding);
  const grants = await listConfigGrants(projectId);
  if (grants.length === 0) return { kind, grants, projectGrants: grants };
  let subject: FolderSubject;
  if (credential.kind === 'service_account' || (credential.kind === 'agent_session' && (kind === 'agent' || kind === 'service_account'))) {
    subject = { agentId: credential.serviceAccountId, projectFolderMade: false };
  } else {
    const teams = grants.some((g) => g.principalType === 'group') ? await resolvePrincipal({ type: 'user', id: actor.userId }, actor.accountId) : null;
    subject = { userId: actor.userId, groupIds: new Set(teams?.groupIds ?? []), projectFolderMade: false };
  }
  return { kind, grants: grants.filter((g) => grantReaches(g, subject)), projectGrants: grants };
}

/**
 * A person's level on the project folder (`/Project`) from the project
 * actions it follows (drives/project-folder.ts `personProjectFolderLevel`):
 * write with `project.file.write` and `project.gitops.push` (what
 * `PUT /workspaces/:id/files/content` asks), read with `project.file.read`,
 * else null: no grant.
 */
export function projectFolderLevelOf(held: { read: boolean; write: boolean; push: boolean }): 'read' | 'write' | null {
  if (held.write && held.push) return 'write';
  return held.read ? 'read' : null;
}

// ─── The write decision with path_access on (Drive-style Access Plan PR4) ─────

/**
 * Decision AD26 (open; this is the recommended answer). A borrowed session
 * (My Kortix, a session of a workspace with no agents) acts as the person
 * who starts it, capped at this level. At `read` its config saves always
 * become suggestions. Another answer is this one constant.
 */
export const BORROWED_CONFIG_LEVEL_CAP: Exclude<PathLevel, 'none'> = 'read';

/**
 * Decision AD28 (open; this is the recommended answer). AD20 also compares
 * path grants: agent X writes agent B's file only when X holds at least B's
 * level on each config path B has a config grant on. False: only the action
 * grants compare ({@link agentHoldsAgent}).
 */
export const AD20_COMPARES_PATH_GRANTS = true;

/**
 * Decision AD17 (recommended, not objected). A suggestion (a held change) is
 * accepted by a person with at least this level on every path it changes
 * (a path whose agent permission lines change needs manage anyway, AD13).
 */
export const SUGGESTION_ACCEPT_LEVEL: 'write' | 'manage' = 'write';

/** Decision AD17: whether a caller may accept a suggestion. A session (an agent, My Kortix) never does. */
export function mayAcceptSuggestion(sessionPrincipal: boolean): boolean {
  return !sessionPrincipal;
}

/**
 * Decision AD29 (open; this is the recommended answer). The root manifest
 * (`kortix.yaml`) and a file it imports at both sides that is no agent file
 * take section rights only (check 3); the `/Config` level does not gate
 * their write. This is the level such a file has before its sections are
 * checked: a person's and a service account's is write (the sections
 * decide); an agent's live rule writes only when it may automerge (T3:
 * without it, every agent held today would save a root section directly);
 * a borrowed session's is its cap (AD26). Another answer: the path's
 * {@link writeLevel} here.
 */
export function sectionFileLevel(kind: ConfigPrincipalKind, automerge: boolean): PathLevel {
  if (kind === 'borrowed') return BORROWED_CONFIG_LEVEL_CAP;
  if (kind === 'agent') return automerge ? 'write' : 'read';
  return 'write';
}

/**
 * The lines of an agent's block that decide what it may do (AD13): a change
 * to one needs manage on the agent's file. `tools`, `skills`, `extensions`
 * and `commands` are not in `AgentGrant` (T19), so the raw block is compared.
 */
export const AGENT_PERMISSION_LINES = [
  'kortix_permissions',
  'connectors',
  'connectors_required',
  'secrets',
  'env',
  'apps',
  'policy_sets',
  'tools',
  'skills',
  'extensions',
  'commands',
] as const;

/** JSON with the keys of every object sorted: equal for equal YAML data. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/** The `agents` map of one file's text: {} for no text, null when it does not parse or holds no map there. */
function agentBlocksOf(text: string | null): Record<string, Record<string, unknown>> | null {
  if (text === null || !text.trim()) return {};
  try {
    const agents = (parseManifestText(text) as Record<string, unknown> | null)?.agents;
    if (agents === undefined || agents === null) return {};
    if (typeof agents !== 'object' || Array.isArray(agents)) return null;
    return agents as Record<string, Record<string, unknown>>;
  } catch {
    return null;
  }
}

/**
 * Whether a change of one agent file from `before` to `after` (that file's
 * own text; null: absent) changes the permission lines of an agent it
 * declares (AD13, T19): compared per agent this file declares, on parsed
 * values (key order and formatting do not count). An agent the change adds
 * changes them (its omitted lines are defaults, such as every secret); an
 * agent it removes changes none (a removal narrows). A side that does not
 * parse changes them (fail closed).
 */
export function agentPermissionLinesChanged(before: string | null, after: string | null): boolean {
  const was = agentBlocksOf(before);
  const now = agentBlocksOf(after);
  if (was === null || now === null) return true;
  for (const [name, block] of Object.entries(now)) {
    const old = Object.hasOwn(was, name) ? was[name] : undefined;
    if (!old || typeof old !== 'object' || !block || typeof block !== 'object') return true;
    for (const line of AGENT_PERMISSION_LINES) if (canonical(old[line]) !== canonical(block[line])) return true;
  }
  return false;
}

/** The action a tree path's rule asks: `project.agent.write` under `/Agents`, `project.skill.write` under `/Skills`, else the config path's ({@link configWriteAction}). */
export function treeWriteAction(tree: string): ConfigWriteAction {
  if (pathWithinFolder(tree, CONFIG_TREE.agents)) return PROJECT_ACTIONS.PROJECT_AGENT_WRITE;
  if (pathWithinFolder(tree, CONFIG_TREE.skills)) return PROJECT_ACTIONS.PROJECT_SKILL_WRITE;
  return configWriteAction(tree.slice(CONFIG_TREE.config.length + 1));
}

/** The agent whose file `tree` is (`/Agents/<name>.yaml`), or null. */
export function agentOfTree(tree: string): string | null {
  const prefix = `${CONFIG_TREE.agents}/`;
  if (!tree.startsWith(prefix)) return null;
  const file = tree.slice(prefix.length);
  return AGENT_FILE_NAME.test(file) ? file.replace(/\.ya?ml$/i, '') : null;
}

/** The tree path of agent `name`'s file: `/Agents/<name>.yaml`, wherever the root is. */
export function agentTreePath(name: string): string {
  return `${CONFIG_TREE.agents}/${name}.yaml`;
}

/** The tree path of skill folder `slug`: `/Skills/<slug>`. */
export function skillTreePath(slug: string): string {
  return `${CONFIG_TREE.skills}/${slug}`;
}

const maxLevel = (a: PathLevel, b: PathLevel): PathLevel => (RANK[a] >= RANK[b] ? a : b);
const minLevel = (a: PathLevel, b: PathLevel): PathLevel => (RANK[a] <= RANK[b] ? a : b);

/** One principal's facts for the write decision (PR4): loaded once per request, then pure. */
export interface WriteLevelFacts {
  kind: ConfigPrincipalKind;
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  /** The config grants that reach the principal. */
  grants: readonly Pick<FolderGrant, 'path' | 'level'>[];
  /** IAM's answer for each config write action the decision asks. */
  may: ConfigMay;
  /** An agent: whether it may automerge (`agentMayAutomerge`); its live rule writes only then (T3). */
  automerge: boolean;
  /** An agent: its own name; its own file takes no AD20 check. */
  agent: string | null;
  /** An agent: whether it holds at least agent `name` ({@link agentHoldsAgent}, AD20). */
  holds: (name: string) => boolean;
}

/**
 * The level at tree path `tree` from the principal's rule and its grants:
 * write when IAM grants the path's action ({@link treeWriteAction}; an
 * agent also needs automerge, T3), manage for `/Agents` with
 * `project.agent.write`, else read; a grant raises it. No cap and no AD20.
 */
export function treeLevel(tree: string, f: Pick<WriteLevelFacts, 'kind' | 'grants' | 'may' | 'automerge'>): PathLevel {
  const action = treeWriteAction(tree);
  const writes = f.may(action) && (f.kind !== 'agent' || f.automerge);
  const rule: PathLevel = !writes ? 'read' : action === PROJECT_ACTIONS.PROJECT_AGENT_WRITE && pathWithinFolder(tree, CONFIG_TREE.agents) ? 'manage' : 'write';
  return maxLevel(rule, grantLevel(f.grants, tree));
}

/**
 * The level of `f`'s principal at config path `path` with `path_access` on
 * (PR4): {@link treeLevel}, capped for a borrowed session (AD26), and read
 * for an agent's write of another agent's file it does not hold (AD20).
 */
export function writeLevel(path: string, f: WriteLevelFacts): PathLevel {
  const tree = treePath(path, f.root);
  let level = treeLevel(tree, f);
  if (f.kind === 'borrowed') level = minLevel(level, BORROWED_CONFIG_LEVEL_CAP);
  const target = agentOfTree(tree);
  if (f.kind === 'agent' && target !== null && target !== f.agent && pathLevelAtLeast(level, 'write') && !f.holds(target)) return 'read';
  return level;
}

/** One path of a change and the level its change needs: write, or manage (AD13: an agent file whose permission lines change). */
export interface WriteNeed {
  path: string;
  need: 'write' | 'manage';
}

/** The first path below what its change needs, with that level; null: every path may be saved. */
export interface WriteShortfall {
  path: string;
  tree: string;
  need: 'write' | 'manage';
  level: PathLevel;
}

/**
 * The write decision (A3.1): every changed path at the level its change
 * needs, in the change's order. Null: the paths may be saved (checks 3 to 5
 * still run). Else the first path below its need: the change becomes a
 * suggestion (held whole, AD8), or 403 where nothing can be held or the
 * level is none. `floor`: a held change's merge needs at least
 * {@link SUGGESTION_ACCEPT_LEVEL} (AD17).
 */
export function decideWrite(
  needs: readonly WriteNeed[],
  levelOf: (path: string) => PathLevel,
  treeOf: (path: string) => string,
  floor: 'write' | 'manage' = 'write',
): WriteShortfall | null {
  for (const { path, need } of needs) {
    const required = RANK[floor] > RANK[need] ? floor : need;
    const level = levelOf(path);
    if (!pathLevelAtLeast(level, required)) return { path, tree: treeOf(path), need: required, level };
  }
  return null;
}

/**
 * AD20 with AD28: whether agent `writer` holds at least agent `target`, so
 * its write of `target`'s file counts as write. `target`'s grant at the base
 * adds nothing the writer lacks (`findGrantEscalation` from no grant to that
 * one; T17: not `holdsEveryGrant`, which asks for every grant), and, with
 * {@link AD20_COMPARES_PATH_GRANTS}, the writer's level ({@link treeLevel})
 * is at least `target`'s on every config path `target` has a config grant on.
 * A target with no grant at the base (a new agent) adds nothing.
 */
export async function agentHoldsAgent(input: {
  writer: AgentGrant;
  writerMayPerform: (action: string) => Promise<boolean>;
  target: { name: string; grant: AgentGrant | undefined; configGrants: readonly Pick<FolderGrant, 'path' | 'level'>[] };
  writerLevel: (tree: string) => PathLevel;
}): Promise<boolean> {
  const { target } = input;
  if (target.grant) {
    const escalation = await findGrantEscalation({
      writer: input.writer,
      writerMayPerform: input.writerMayPerform,
      allPermissions: AGENT_DEFAULT_CEILING,
      before: new Map(),
      after: new Map([[target.name, target.grant]]),
    });
    if (escalation) return false;
  }
  if (!AD20_COMPARES_PATH_GRANTS) return true;
  return target.configGrants.every((g) => pathLevelAtLeast(input.writerLevel(g.path), g.level));
}

// ─── Who reads a person's suggestion (AD17) ──────────────────────────────────

/**
 * A person's facts for the suggestions they may accept (AD17), loaded once
 * per request ({@link loadSuggestionAccepter}): their config grants and IAM's
 * answer for each config write action a tree path's rule asks.
 */
export interface SuggestionAccepter {
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  grants: readonly Pick<FolderGrant, 'path' | 'level'>[];
  may: ConfigMay;
}

/** Every action {@link treeWriteAction} answers: one IAM question each. */
const TREE_WRITE_ACTIONS: readonly ConfigWriteAction[] = [
  ...new Set<ConfigWriteAction>([PROJECT_ACTIONS.PROJECT_AGENT_WRITE, PROJECT_ACTIONS.PROJECT_SKILL_WRITE, PROJECT_ACTIONS.PROJECT_FILE_WRITE, ...Object.values(CONFIG_FOLDER_WRITE)]),
];

/** {@link SuggestionAccepter} of `actor` (a person) in `projectId`: the project's config grants once, and one IAM question per tree write action. */
export async function loadSuggestionAccepter(actor: Actor, projectId: string, root: string): Promise<SuggestionAccepter> {
  const { grants } = await loadConfigPrincipal(actor, projectId);
  const allowed = new Set<string>();
  for (const action of TREE_WRITE_ACTIONS) if ((await authorize(actor, action, { type: 'project', id: projectId })).allowed) allowed.add(action);
  return { root, grants, may: (action) => allowed.has(action) };
}

/**
 * Decision AD17 for a reader of a person's suggestion: whether a person at
 * `f` may accept a held change of `paths`: at least
 * {@link SUGGESTION_ACCEPT_LEVEL} ({@link treeLevel}: their rule and grants)
 * on every path its write or remove needs ({@link configWriteTargets}). No
 * held path (a merged suggestion): no. The root manifest and a file it
 * imports count at their `/Config` level here: their section rights (AD29)
 * need the change's text, which only the merge reads. A path whose agent
 * permission lines change needs manage at the merge (AD13), not here.
 */
export function acceptsHeldPaths(paths: readonly { path: string; removed: boolean }[], f: SuggestionAccepter): boolean {
  if (paths.length === 0) return false;
  const facts = { kind: 'person' as const, grants: f.grants, may: f.may, automerge: false };
  return paths.every(({ path, removed }) =>
    configWriteTargets(path, removed ? 'remove' : 'write').every((target) => pathLevelAtLeast(treeLevel(treePath(target, f.root), facts), SUGGESTION_ACCEPT_LEVEL)),
  );
}

// ─── Route write gates with path_access on (PR4) ─────────────────────────────

/** A config route's write gate: what it writes. */
export type ConfigRouteGate =
  /** `PUT /agents/:name/config|scope`, `POST /secrets/:id/grant`: an agent's file. */
  | 'agent'
  /** `POST /skills`: a skill folder. */
  | 'skill'
  /** `POST /skills/remove`: a skill folder, and the agents that name it. */
  | 'skill_remove'
  /** `PUT /files/content`: one file (a config file where the config volume serves the workspace). */
  | 'file';

/** The actions each route gate asserts, in its order: the gate with `path_access` off, unchanged. */
const ROUTE_GATE_ACTIONS: Record<ConfigRouteGate, readonly string[]> = {
  agent: [PROJECT_ACTIONS.PROJECT_AGENT_WRITE],
  skill: [PROJECT_ACTIONS.PROJECT_SKILL_WRITE],
  skill_remove: [PROJECT_ACTIONS.PROJECT_SKILL_WRITE, PROJECT_ACTIONS.PROJECT_AGENT_WRITE],
  file: [PROJECT_ACTIONS.PROJECT_FILE_WRITE, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH],
};

/** The actions route gate `gate` asserts today, in order. */
export function configRouteGateActions(gate: ConfigRouteGate): readonly string[] {
  return ROUTE_GATE_ACTIONS[gate];
}

/**
 * The action whose holder manages every agent file (the role rule's manage
 * term at `/Agents`): what a write of an agent's permission lines outside its
 * file asks (the connector access route, AD13). A config grant does not
 * open that route: it never reads the project, so `path_access` is not known there.
 */
export const AGENT_FILE_MANAGE_ACTION = PROJECT_ACTIONS.PROJECT_AGENT_WRITE;

/**
 * The level a route gate reads at `tree` with `path_access` on (PR4): read
 * when the principal's rule reads that folder (`/Agents`: every member, by
 * `project.read`, which the route's project load asked; `/Skills` and
 * `/Config`: `project.file.read`, `readsFiles`), else the best config grant
 * that reaches it, else none. Read or more: the caller may suggest; the save
 * decides between a save and a suggestion.
 */
export function routeReadLevel(tree: string, readsFiles: boolean, grants: readonly Pick<FolderGrant, 'path' | 'level'>[]): PathLevel {
  const rule: PathLevel = pathWithinFolder(tree, CONFIG_TREE.agents) || readsFiles ? 'read' : 'none';
  return maxLevel(rule, grantLevel(grants, tree));
}

/** The action a config write refusal is denied as when it names none: the files route's, `project.file.write`. */
export function refusalActionOf(action: string | undefined): string {
  return action ?? PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}
