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
 * Reads with `path_access` on (A4.1): the read scope
 * (projects/lib/project-resources.ts) asks {@link configAccessLevel} with its
 * `hidden` test (the usable agents and skills) and the config grants. A path
 * is none, and answers 404 naming no path, where the scope hides it and no
 * grant opens it; with no grant stored, exactly where it hides it today.
 */
import { and, asc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { iamRoles, roleAssignments } from '@kortix/db';
import { AGENT_FILES_DIR } from '@kortix/manifest-schema';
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
  type FolderPrincipalType,
} from '../drives/folders';
import { type ConfigFolder, configFolderOf, configRelativePath } from '../shared/config-folders';
import { db, withDbTransaction } from '../shared/db';
import type { TokenBinding } from '../types';
import { PROJECT_ACTIONS } from './actions';
import { actingTokenBinding, type Actor, type Credential } from './actor';
import { assignRole, revokeAssignment, SYSTEM_ACTOR } from './assignments';
import { type KeyScopes, keyScopeAllows } from './key-scope';
import { resolvePrincipal, type Verdict } from './authorize';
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
    if (grantCounts(g, subject.projectFolderMade, subject.pathAccess) && grantCovers(g.path, path, channels) && grantReaches(g, subject)) best = maxFolderAccess(best, g.level);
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
 *   a session-bound PAT, an ungoverned agent session). It takes that
 *   person's rule and no config grant to them or their teams (AD12,
 *   {@link loadConfigPrincipal}). An activated agent session (its service
 *   account has a role) is this kind too, but it acts as a governed agent
 *   does: its service account's grants, at their full level, and the
 *   session's hold rule decides whether its change is saved or held.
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
export const CONFIG_TREE = { agents: '/Agents', skills: '/Skills', config: '/Config' } as const;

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

/**
 * The tree path whose level config path `configPath` takes: its own tree
 * path ({@link treePath}), except a path of an agents folder: the one
 * beside the root (`agents`, or `config/agents` for `config/kortix.yaml`)
 * and the `agents` config folder of the repository root. The folder itself
 * takes `/Agents`, and `<folder>/<n>` and every path below or beside it
 * (`<folder>/<n>.md`, `<folder>/<n>/prompt.md`) take the agent file
 * `/Agents/<n>.yaml`. So the level of an agent's prompt is its agent's: a
 * `/Config` grant never opens it, and the closed-agent scope hides it by the
 * agent's name. Only the level moves: the Files tree still shows the path
 * where {@link treePath} puts it.
 */
export function levelTreePath(configPath: string, root: string): string {
  const tree = treePath(configPath, root);
  if (tree.startsWith(`${CONFIG_TREE.agents}/`)) return tree;
  const name = agentFolderEntry(configPath, root);
  if (name === null) return tree;
  return name ? `${CONFIG_TREE.agents}/${name}.yaml` : CONFIG_TREE.agents;
}

/**
 * The agent a path of an agents folder ({@link levelTreePath}) belongs to:
 * the first name below the folder, up to its first dot; `''` for the folder
 * itself; null for a path of no agents folder.
 */
function agentFolderEntry(configPath: string, root: string): string | null {
  const path = configRelativePath(configPath) ?? configPath;
  for (const folder of new Set([`${root.slice(0, root.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`, AGENT_FILES_DIR])) {
    if (path === folder) return '';
    if (path.startsWith(`${folder}/`)) return path.slice(folder.length + 1).split('/')[0]!.split('.')[0]!;
  }
  return null;
}

/**
 * The action whose rule decides the level at config path `configPath` with
 * `path_access` on: `project.agent.write` for every path whose level an
 * agent file or `/Agents` decides ({@link levelTreePath}), the agents folder
 * beside a root in a folder (`config/agents/<n>.yaml`) included; else the
 * action that writes the path today ({@link configWriteAction}). So an
 * agent's live rule and its seed rows agree at every path. Flag off, check 2
 * still asks {@link configWriteAction}: `project.file.write` for
 * `config/agents/<n>.yaml`.
 */
export function configLevelAction(configPath: string, root: string): ConfigWriteAction {
  return levelAction(configPath, levelTreePath(configPath, root));
}

function levelAction(configPath: string, tree: string): ConfigWriteAction {
  return pathWithinFolder(tree, CONFIG_TREE.agents) ? PROJECT_ACTIONS.PROJECT_AGENT_WRITE : configWriteAction(configPath);
}

/**
 * The tree path whose level tree path `tree` takes ({@link levelTreePath}
 * of its config path): `/Config/agents/<n>.md` takes `/Agents/<n>.yaml`,
 * `/Config/agents` takes `/Agents`; every other tree path, and one that is
 * no config path, takes its own.
 */
export function levelTreeOf(tree: string, root: string): string {
  const source = configTreeSource(tree, root);
  return source ? levelTreePath(source, root) : tree;
}

/** What a principal may do, as IAM answers it for this request: `authorize` of each config write action asked. */
export type ConfigMay = (action: ConfigWriteAction) => boolean;

/**
 * A person's or a service account's level at a config path from its role
 * (live, per request, never stored). It equals today's check 2: write when
 * IAM grants the action that writes the path today
 * ({@link configWriteAction} of the config path), manage for an agent file
 * (`/Agents`) with `project.agent.write`. Below write, the read terms
 * (Drive-style Access Plan A4.1): `/Agents` reads with no action
 * (`project.read` reads every agent's view); `/Skills` and `/Config` read
 * only with `project.file.read` (`fileRead`), else none. The usable agents
 * and skills are the read scope's `hidden` ({@link configAccessLevel}).
 */
export function roleRule(may: ConfigMay, configPath: string, tree: string, fileRead = true): PathLevel {
  return liveRule(may, configPath, tree, fileRead);
}

/**
 * An agent's level at a config path while no seeded grant decides it (the
 * live agent rule): the same as {@link roleRule}, where `may` and `fileRead`
 * are IAM's answers for the agent, its list ∩ ceiling. The automerge term
 * joins it with the write decision (A3); the seed (A2.3) freezes it into
 * grants.
 */
export function agentRule(may: ConfigMay, configPath: string, tree: string, fileRead = true): PathLevel {
  return liveRule(may, configPath, tree, fileRead);
}

function liveRule(may: ConfigMay, configPath: string, tree: string, fileRead: boolean): PathLevel {
  const action = levelAction(configPath, tree);
  if (may(action)) return action === PROJECT_ACTIONS.PROJECT_AGENT_WRITE && pathWithinFolder(tree, CONFIG_TREE.agents) ? 'manage' : 'write';
  return fileRead || pathWithinFolder(tree, CONFIG_TREE.agents) ? 'read' : 'none';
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
  /**
   * The workspace was seeded (A2.3, {@link pathAccessSeedOf}): an agent's
   * level is its grants only, never its live rule. Absent or false: the live
   * agent rule still decides (T12: `KORTIX_PATH_ACCESS=on` seeds nothing).
   */
  seeded?: boolean;
  /**
   * The principal holds `project.file.read`, the read term of the rule at
   * `/Skills` and `/Config` ({@link roleRule}). Absent: the decision point
   * asked its own read right before it asks the level, and that right
   * stands for the term. Every read of the read scope today does (the file
   * and version routes ask `project.file.read`, a change request's diff
   * `project.gitops.read`, a by-name route `project.read`), and so does
   * check 2, which decides no read.
   */
  fileRead?: boolean;
  /**
   * The scope of the workspace key the principal acts with (a PAT with
   * `account_tokens.scopes`): it caps the level. A config grant never raises
   * a path above read where the scope does not hold the path's write action
   * ({@link grantWithinScope}). Absent: no key scope (a browser login, an
   * unscoped PAT, a session).
   */
  keyScopes?: KeyScopes | null;
}

/**
 * The level a config grant gives at a path whose write action is `action`,
 * under the acting key's scope: `granted`, but at most read where the scope
 * does not hold `action`. A key never exceeds its scope, and a grant to its
 * person does not widen it.
 */
export function grantWithinScope(granted: PathLevel, action: string, keyScopes: KeyScopes | null | undefined): PathLevel {
  return keyScopes && RANK[granted] > RANK.read && !keyScopeAllows(keyScopes, action) ? 'read' : granted;
}

/**
 * The level at config path `path` with `path_access` on: the best of the
 * principal's rule (an agent's live rule, else its role's; a borrowed
 * session's is its person's) and its config grants. A path the read scope
 * hides (`hidden`: a file of an agent or a skill IAM closes to the
 * principal) takes no rule; a grant still opens it.
 */
export function configAccessLevel(path: string, facts: Pick<ConfigPathFacts, 'writes' | 'hidden'>, access: ConfigAccessFacts): PathLevel {
  const tree = levelTreePath(path, access.root);
  const may: ConfigMay = (action) => facts.writes.has(action);
  const fileRead = access.fileRead ?? true;
  // Grants only, once seeded: the agent's `kortix_permissions` no longer move a path's level (T10).
  const seededAgent = access.kind === 'agent' && access.seeded === true;
  const rule =
    seededAgent || facts.hidden?.(path) ? 'none' : access.kind === 'agent' ? agentRule(may, path, tree, fileRead) : roleRule(may, path, tree, fileRead);
  const granted = grantWithinScope(grantLevel(access.grants, tree), levelAction(path, tree), access.keyScopes);
  return RANK[granted] > RANK[rule] ? granted : rule;
}

/**
 * {@link loadConfigWriteFacts} with `path_access` on: asks IAM each path's
 * level action ({@link configLevelAction}) once, in the order of `targets`,
 * and stops at the first path below write by {@link configAccessLevel}
 * (rule and grants). With no grant, it asks what today's load asks and stops
 * where it stops, except in the agents folder beside a root in a folder,
 * where it asks `project.agent.write`.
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
    const action = configLevelAction(path, access.root);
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
 * `projectId` that reach it: a person's to them and to their teams, an
 * agent's or a service account's to its service account. A session never
 * reaches a grant to its person or their teams (decision AD12, as a Drive
 * share): an activated agent session (its service account has a role, and
 * it authorizes as the agent) reaches its service account's grants only; a
 * session-bound PAT, My Kortix and an ungoverned agent session reach none,
 * and their level is the live rule. Reads the project's config grants once
 * (none for a session that reaches none); the token row (a PAT, or an agent's or a bot's token) and the
 * person's teams (only when a grant names a team) come from IAM's memos.
 */
export async function loadConfigPrincipal(actor: Actor, projectId: string): Promise<Omit<ConfigAccessFacts, 'root'>> {
  const credential = actor.credential;
  // Every token credential: a PAT, and a key or a session token of an agent or a bot (`agent_session`), whose row
  // may carry a key scope (accounts/core/workspace-keys.ts). The kind reads a PAT's binding only.
  const binding = credential.kind === 'pat' || credential.kind === 'agent_session' ? (await actingTokenBinding(actor)).binding : null;
  const kind = configPrincipalKind(credential, credential.kind === 'pat' ? binding : null);
  const agentId =
    credential.kind === 'service_account' || (credential.kind === 'agent_session' && (kind === 'agent' || kind === 'service_account' || credential.activated))
      ? credential.serviceAccountId
      : null;
  // A session that acts for its person (`borrowed`) and is no activated agent: the live rule only.
  if (kind === 'borrowed' && agentId === null) return { kind, grants: [] };
  // A workspace key's scope caps every level its grants give (`grantWithinScope`).
  const scoped = binding?.scopes ? { keyScopes: binding.scopes } : {};
  const grants = await listConfigGrants(projectId);
  if (grants.length === 0) return { kind, grants, ...scoped };
  let subject: FolderSubject;
  if (agentId !== null) {
    subject = { agentId, projectFolderMade: false };
  } else {
    const teams = grants.some((g) => g.principalType === 'group') ? await resolvePrincipal({ type: 'user', id: actor.userId }, actor.accountId) : null;
    subject = { userId: actor.userId, groupIds: new Set(teams?.groupIds ?? []), projectFolderMade: false };
  }
  return { kind, grants: grants.filter((g) => grantReaches(g, subject)), ...scoped };
}

/**
 * Whether `actor` is a person whose config grants ({@link loadConfigPrincipal}:
 * theirs and their teams') open every config path of `paths` at read or
 * above, for a root manifest at `root`. The `project.file.read` gate of the
 * config routes asks it after IAM refused (Drive-style Access Plan S4,
 * projects/lib/http-project-access.ts `ConfigRequestPaths`). Only a person:
 * a session never reaches its person's grants, and an agent's or a service
 * account's read right stays its own (its list, its role), so the seed,
 * which freezes every agent's rule into grants, moves no gate (T3). Only
 * with no key scope: a workspace key whose scope leaves the read out stays
 * without it. A path takes the grants of its level tree path
 * ({@link levelTreePath}): an agent's prompt opens with its agent file.
 */
export async function configGrantsReadEvery(actor: Actor, projectId: string, root: string, paths: readonly string[]): Promise<boolean> {
  const { kind, grants, keyScopes } = await loadConfigPrincipal(actor, projectId);
  // A workspace key with a scope acts inside that scope only: a grant to its person never stands for a right it left out.
  if (kind !== 'person' || keyScopes || grants.length === 0) return false;
  return paths.every((path) => grantLevel(grants, levelTreePath(path, root)) !== 'none');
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

// ─── Config grants: the tree, the seed, the store (Drive-style Access Plan A2.3, A2.5) ───

/** `path` is a config tree path: one of the tree's top folders, or a path below one. */
export function isConfigTreePath(path: string): boolean {
  return Object.values(CONFIG_TREE).some((top) => pathWithinFolder(path, top));
}

/**
 * The config path tree path `tree` stands on (the inverse of {@link treePath}),
 * for a root manifest at `root`: a top folder's config folder (`/Agents`: the
 * agent folder, `agents`; `/Skills`, `skills`; `/Config`, `''`, the whole
 * config), else a repository-relative path. Null for a path that is not the
 * tree path of its own config path (`/Config/agents/a.yaml` is
 * `/Agents/a.yaml`). The same name and answer as the Files tree's own
 * (Drive-style Access Plan A2.1): one copy stays when both land.
 */
export function configTreeSource(tree: string, root: string): string | null {
  const agentsFolder = `${root.slice(0, root.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`;
  let path: string | null = null;
  if (tree === CONFIG_TREE.agents) return agentsFolder;
  if (tree === CONFIG_TREE.skills) return 'skills';
  if (tree === CONFIG_TREE.config) return '';
  if (tree.startsWith(`${CONFIG_TREE.agents}/`)) path = `${agentsFolder}/${tree.slice(CONFIG_TREE.agents.length + 1)}`;
  else if (tree.startsWith(`${CONFIG_TREE.skills}/`)) path = `skills/${tree.slice(CONFIG_TREE.skills.length + 1)}`;
  else if (tree.startsWith(`${CONFIG_TREE.config}/`)) path = tree.slice(CONFIG_TREE.config.length + 1);
  const relative = path === null ? null : configRelativePath(path);
  return relative !== null && treePath(relative, root) === tree ? relative : null;
}

/**
 * The level at tree path `tree` (a file or a folder of the config tree) with
 * `path_access` on, for the share routes (design §1 `roleRule` and
 * `agentRule`): the best of the principal's rule and its config grants.
 * `tree` is a level tree path ({@link levelTreeOf}). The rule: the tree
 * path's write action ({@link configTreeWriteAction}) gives manage in
 * `/Agents` and write elsewhere; else `/Agents` reads (every member holds
 * `project.read`), and `/Skills` and `/Config` read with
 * `project.file.read`, else none. A seeded agent takes its grants only.
 * `may` answers the write action and `project.file.read`.
 *
 * The agent and skill read scope (`scope`): a path of an agent or a skill
 * IAM closes to the principal takes no rule, as on a read
 * ({@link configAccessLevel} `hidden`); a grant still opens it. A folder
 * that holds such a path (`/Agents` while IAM closes an agent) gives write
 * by the rule, never manage: a share of it would open what the principal
 * cannot see. The key scope caps the grants ({@link grantWithinScope}).
 */
export function configShareLevel(
  tree: string,
  root: string,
  may: (action: string) => boolean,
  access: Pick<ConfigAccessFacts, 'kind' | 'grants' | 'seeded' | 'keyScopes'>,
  scope: { closed: boolean; holdsClosed: boolean } = { closed: false, holdsClosed: false },
): PathLevel {
  const action = configTreeWriteAction(tree, root);
  const inAgents = pathWithinFolder(tree, CONFIG_TREE.agents);
  const rule: PathLevel =
    (access.kind === 'agent' && access.seeded === true) || scope.closed
      ? 'none'
      : may(action)
        ? inAgents && !scope.holdsClosed
          ? 'manage'
          : 'write'
        : inAgents || may(PROJECT_ACTIONS.PROJECT_FILE_READ)
          ? 'read'
          : 'none';
  const granted = grantWithinScope(grantLevel(access.grants, tree), action, access.keyScopes);
  return RANK[granted] > RANK[rule] ? granted : rule;
}

/** The write action a path of the tree takes, for the share dialog's general access (the role rule). */
export function configTreeWriteAction(tree: string, root: string): ConfigWriteAction {
  const path = configTreeSource(tree, root);
  if (pathWithinFolder(tree, CONFIG_TREE.agents)) return PROJECT_ACTIONS.PROJECT_AGENT_WRITE;
  if (pathWithinFolder(tree, CONFIG_TREE.skills)) return PROJECT_ACTIONS.PROJECT_SKILL_WRITE;
  return path ? configWriteAction(path) : PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}

/**
 * The level the role rule gives a person whose role grants `tree`'s write
 * action ({@link configTreeWriteAction}): manage in `/Agents`, else write.
 * Every other person with project access reads it.
 */
export function configRoleRuleLevel(tree: string): 'manage' | 'write' {
  return pathWithinFolder(tree, CONFIG_TREE.agents) ? 'manage' : 'write';
}

/**
 * The project metadata key of the seed marker: `{ version, at }`, the
 * version of the last seed and the time of the first (A2.3).
 */
export const PATH_ACCESS_SEED_KEY = 'path_access_seed';

/**
 * The project metadata key a save writes (`true`) when the config grant
 * upkeep after it failed (projects/config-source/config-grant-upkeep.ts):
 * the next save of the workspace prunes every stale config grant before its
 * own upkeep, then clears it; so does the next seed.
 */
export const PATH_ACCESS_RECONCILE_KEY = 'path_access_reconcile_pending';

/** Whether a save left `metadata`'s workspace to reconcile its config grants ({@link PATH_ACCESS_RECONCILE_KEY}). */
export function pathAccessReconcilePending(metadata: unknown): boolean {
  return !!metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>)[PATH_ACCESS_RECONCILE_KEY] === true;
}

export interface PathAccessSeedMarker {
  /** The config volume version the agents were read at. */
  version: string;
  /** When the seed ran (ISO 8601). */
  at: string;
}

/** The seed marker of a project's metadata, or null: the workspace was never seeded. */
export function pathAccessSeedOf(metadata: unknown): PathAccessSeedMarker | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const marker = (metadata as Record<string, unknown>)[PATH_ACCESS_SEED_KEY];
  if (!marker || typeof marker !== 'object') return null;
  const { version, at } = marker as Record<string, unknown>;
  return typeof version === 'string' && typeof at === 'string' ? { version, at } : null;
}

/** An agent's level at each top folder of the tree, as its live rule answers it (A2.3). */
export interface AgentSeedLevels {
  agents: 'manage' | 'read';
  skills: PathLevel;
  config: PathLevel;
}

/**
 * The live agent rule at the top of each tree folder, the automerge term
 * included (design §1 `agentRule`, trap T3: an agent whose change is held
 * today is held after the seed): `/Agents` manage with `project.agent.write`
 * and automerge, else read; `/Skills` write with `project.skill.write` and
 * automerge, read with `project.file.read`, else none; `/Config` the same
 * with `project.file.write`. `may` is IAM's answer for the agent (its list
 * ∩ its ceiling); `automerge` is `agentMayAutomerge`.
 */
export function agentSeedLevels(may: (action: string) => boolean, automerge: boolean): AgentSeedLevels {
  const reads: PathLevel = may(PROJECT_ACTIONS.PROJECT_FILE_READ) ? 'read' : 'none';
  return {
    agents: automerge && may(PROJECT_ACTIONS.PROJECT_AGENT_WRITE) ? 'manage' : 'read',
    skills: automerge && may(PROJECT_ACTIONS.PROJECT_SKILL_WRITE) ? 'write' : reads,
    config: automerge && may(PROJECT_ACTIONS.PROJECT_FILE_WRITE) ? 'write' : reads,
  };
}

/**
 * The config grants that hold an agent's seed levels: `/Agents`, its own
 * file `ownFile` (read, AD19), `/Skills` and `/Config`; none for a level of
 * none. `readOnly` caps every level at read (AD27, a new agent's seed).
 */
export function agentSeedGrants(levels: AgentSeedLevels, ownFile: string, readOnly = false): Array<{ path: string; level: FolderLevel }> {
  const cap = (level: PathLevel): PathLevel => (readOnly && RANK[level] > RANK.read ? 'read' : level);
  const rows: Array<{ path: string; level: PathLevel }> = [
    { path: CONFIG_TREE.agents, level: cap(levels.agents) },
    { path: ownFile, level: 'read' },
    { path: CONFIG_TREE.skills, level: cap(levels.skills) },
    { path: CONFIG_TREE.config, level: cap(levels.config) },
  ];
  return rows.flatMap((r) => (r.level === 'none' ? [] : [{ path: r.path, level: r.level }]));
}

/**
 * The actions that decide a config path today. On a seeded workspace they
 * no longer open or close an agent's paths: its config grants do. The
 * manifest validator warns when an agent's `kortix_permissions` adds one
 * ({@link configPathActionWarning}).
 */
const PATH_DECIDING_ACTIONS: readonly string[] = [
  PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
  PROJECT_ACTIONS.PROJECT_SKILL_WRITE,
  PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE,
];

/** The warning the manifest validator gives for an agent list that adds a path-deciding action on a seeded workspace. */
export const CONFIG_PATH_ACTION_WARNING = 'this action does not open agent files while Drive-style access is on; share the folder';

/** The path-deciding actions an agent list holds (legacy or workspace spelling), each once; every one for `all`. */
export function pathDecidingActions(permissions: readonly string[] | 'all', normalize: (action: string) => string): string[] {
  if (permissions === 'all') return [...PATH_DECIDING_ACTIONS];
  return [...new Set(permissions.map(normalize).filter((a) => PATH_DECIDING_ACTIONS.includes(a)))];
}

const ROLE_BY_LEVEL: Record<FolderLevel, string> = { read: 'folder-reader', write: 'folder-writer', manage: 'folder-manager' };

/** How the grant store names a principal kind: an agent is its service account. */
export const storedPrincipalType = (type: FolderPrincipalType): 'user' | 'group' | 'service_account' => (type === 'agent' ? 'service_account' : type);

/**
 * Give one principal one level on one config tree path, replacing what it
 * had there (the twin of `setFolderGrant`, drives/service.ts): one level per
 * (principal, path), roles `folder-reader|writer|manager`, object type
 * `config`, never a `folder` row (T7). The caller checked who may.
 */
export async function setConfigGrant(input: {
  accountId: string;
  projectId: string;
  path: string;
  principal: { type: FolderPrincipalType; id: string };
  level: FolderLevel;
  source: 'manual' | 'system' | 'seed';
  grantedBy: string | null;
}): Promise<string> {
  const principalType = storedPrincipalType(input.principal.type);
  const assignment = await assignRole(SYSTEM_ACTOR, input.accountId, {
    principal: { type: principalType, id: input.principal.id },
    roleKey: ROLE_BY_LEVEL[input.level],
    scope: { type: 'project', id: input.projectId },
    object: { type: 'config', id: input.path },
    source: input.source,
    grantedBy: input.grantedBy,
  });
  const others = await db
    .select({ id: roleAssignments.assignmentId })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.accountId, input.accountId),
        objectGrantScoped(),
        eq(roleAssignments.scopeId, input.projectId),
        eq(roleAssignments.objectType, 'config'),
        eq(roleAssignments.objectId, input.path),
        eq(roleAssignments.principalType, principalType),
        eq(roleAssignments.principalId, input.principal.id),
        ne(roleAssignments.assignmentId, assignment.assignmentId),
      ),
    );
  for (const o of others) await revokeAssignment(SYSTEM_ACTOR, input.accountId, o.id, { skipWriterAuthz: true });
  return assignment.assignmentId;
}

/**
 * Run `fn` in one transaction that holds the project's config grant lock:
 * the seed, a share, and the grants a save keeps in line take turns, so a
 * seed never reads a person's share half written (T20).
 */
export function withConfigGrantLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  return withDbTransaction(async () => {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`config-grants:${projectId}`}, 0))`);
    return fn();
  });
}

/** Remove one config grant (audited, the caches dropped). The caller checked who may. */
export async function removeConfigGrant(accountId: string, grantId: string): Promise<void> {
  await revokeAssignment(SYSTEM_ACTOR, accountId, grantId, { skipWriterAuthz: true });
}

/** A stored config grant row: {@link FolderGrant} with its grant id, source and stored principal id. */
export type ConfigGrantRow = FolderGrant & { grantId: string; source: string };

/**
 * The config grants of `projectId` on tree path `path` or below it, or held
 * by one of the service accounts `principals` (an agent's own grants
 * anywhere): the rows a removed path or agent leaves behind (T16).
 */
export async function configGrantsOf(projectId: string, scope: { paths?: readonly string[]; principals?: readonly string[] }): Promise<ConfigGrantRow[]> {
  const paths = scope.paths ?? [];
  const principals = new Set(scope.principals ?? []);
  if (paths.length === 0 && principals.size === 0) return [];
  return (await listConfigGrants(projectId)).filter(
    (g): g is ConfigGrantRow =>
      g.grantId !== undefined &&
      g.source !== undefined &&
      (paths.some((p) => pathWithinFolder(g.path, p)) || (g.principalType === 'agent' && principals.has(g.principalId))),
  );
}
