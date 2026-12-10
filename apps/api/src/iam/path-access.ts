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
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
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
} from '../drives/folders';
import { type ConfigFolder, configFolderOf, configRelativePath } from '../shared/config-folders';
import { db } from '../shared/db';
import type { TokenBinding } from '../types';
import { PROJECT_ACTIONS } from './actions';
import { actingTokenBinding, type Actor, type Credential } from './actor';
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
  const action = configWriteAction(configPath);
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
   * The principal holds `project.file.read`, the read term of the rule at
   * `/Skills` and `/Config` ({@link roleRule}). Absent: the decision point
   * asked its own read right before it asks the level, and that right
   * stands for the term. Every read of the read scope today does (the file
   * and version routes ask `project.file.read`, a change request's diff
   * `project.gitops.read`, a by-name route `project.read`), and so does
   * check 2, which decides no read.
   */
  fileRead?: boolean;
}

/**
 * The level at config path `path` with `path_access` on: the best of the
 * principal's rule (an agent's live rule, else its role's; a borrowed
 * session's is its person's) and its config grants. A path the read scope
 * hides (`hidden`: a file of an agent or a skill IAM closes to the
 * principal) takes no rule; a grant still opens it.
 */
export function configAccessLevel(path: string, facts: Pick<ConfigPathFacts, 'writes' | 'hidden'>, access: ConfigAccessFacts): PathLevel {
  const tree = treePath(path, access.root);
  const may: ConfigMay = (action) => facts.writes.has(action);
  const fileRead = access.fileRead ?? true;
  const rule = facts.hidden?.(path) ? 'none' : access.kind === 'agent' ? agentRule(may, path, tree, fileRead) : roleRule(may, path, tree, fileRead);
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
 * `projectId` that reach it: a person's to them and to their teams, an
 * agent's or a service account's to its service account. A session never
 * reaches a grant to its person or their teams (decision AD12, as a Drive
 * share): an activated agent session (its service account has a role, and
 * it authorizes as the agent) reaches its service account's grants only; a
 * session-bound PAT, My Kortix and an ungoverned agent session reach none,
 * and their level is the live rule. Reads the project's config grants once
 * (none for a session that reaches none); the token row (a PAT) and the
 * person's teams (only when a grant names a team) come from IAM's memos.
 */
export async function loadConfigPrincipal(actor: Actor, projectId: string): Promise<Omit<ConfigAccessFacts, 'root'>> {
  const credential = actor.credential;
  const binding = credential.kind === 'pat' ? (await actingTokenBinding(actor)).binding : null;
  const kind = configPrincipalKind(credential, binding);
  const agentId =
    credential.kind === 'service_account' || (credential.kind === 'agent_session' && (kind === 'agent' || kind === 'service_account' || credential.activated))
      ? credential.serviceAccountId
      : null;
  // A session that acts for its person (`borrowed`) and is no activated agent: the live rule only.
  if (kind === 'borrowed' && agentId === null) return { kind, grants: [] };
  const grants = await listConfigGrants(projectId);
  if (grants.length === 0) return { kind, grants };
  let subject: FolderSubject;
  if (agentId !== null) {
    subject = { agentId, projectFolderMade: false };
  } else {
    const teams = grants.some((g) => g.principalType === 'group') ? await resolvePrincipal({ type: 'user', id: actor.userId }, actor.accountId) : null;
    subject = { userId: actor.userId, groupIds: new Set(teams?.groupIds ?? []), projectFolderMade: false };
  }
  return { kind, grants: grants.filter((g) => grantReaches(g, subject)) };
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

// ─── Config in the Files tree (Drive-style Access Plan A2.1, PR6a) ─────────

/**
 * The top folders of the config tree, as the Files tree lists them while
 * `path_access` is on (decision AD15): `/Agents`, `/Skills`, `/Config`.
 */
export const CONFIG_TREE_FOLDERS: readonly string[] = [CONFIG_TREE.agents, CONFIG_TREE.skills, CONFIG_TREE.config];

/** The top folder of the config tree that holds Files path `path` (exact case), or null: the path is the Drive's. */
export function configTreeFolderOf(path: string): string | null {
  return CONFIG_TREE_FOLDERS.find((folder) => pathWithinFolder(path, folder)) ?? null;
}

/**
 * The config path of tree path `tree` for a root manifest at `root`: the
 * inverse of {@link treePath}. A tree folder answers its config folder
 * (`/Config/workflows` → `workflows`, `/Skills/triage` → `skills/triage`).
 * Null for a top folder itself and for a tree path no config path maps to:
 * `/Agents/<x>` that is not one `<name>.yaml` or `.yml`, `/Config/skills/…`
 * (it is `/Skills/…`), `/Config/agents/<n>.yaml` beside the root (it is
 * `/Agents/<n>.yaml`), a path that climbs or names no file.
 */
export function configPathOf(tree: string, root: string): string | null {
  const top = CONFIG_TREE_FOLDERS.find((folder) => tree.startsWith(`${folder}/`));
  if (!top) return null;
  const rest = tree.slice(top.length + 1);
  const candidate = top === CONFIG_TREE.agents ? `${agentFolderOf(root)}/${rest}` : top === CONFIG_TREE.skills ? `skills/${rest}` : rest;
  const path = configRelativePath(candidate);
  return path && treePath(path, root) === tree ? path : null;
}

/** The agent folder beside root manifest `root`: `agents`, or `config/agents` for `config/kortix.yaml`. */
function agentFolderOf(root: string): string {
  return `${root.slice(0, root.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`;
}

/**
 * What the read terms of the Files tree read for one principal (design §1
 * `roleRule` and `agentRule`, read side): `project.file.read` as the raw
 * config file routes ask it (a session also needs its repository access),
 * and the agents and skills IAM closes to the principal (today's member-tier
 * scope, `hiddenResourcesForRequest`; null where it does not apply).
 */
export interface ConfigTreeReads {
  fileRead: boolean;
  closedAgent: ((name: string) => boolean) | null;
  closedSkill: ((slug: string) => boolean) | null;
}

/**
 * Whether the principal's rule reads tree path `tree` (design §1): an agent
 * file, unless IAM closes that agent (`/Agents` itself needs no action:
 * `project.read` is every member's); `/Skills`, with
 * `project.skill.write` or `project.file.read`, unless IAM closes the skill;
 * `/Config`, with `project.file.read` (or `project.file.write`). Where it
 * does not, the rule is none; a config grant still opens the path.
 */
export function configTreeReadable(tree: string, writes: ReadonlySet<string>, reads: ConfigTreeReads): boolean {
  if (pathWithinFolder(tree, CONFIG_TREE.agents)) {
    const name = tree.slice(CONFIG_TREE.agents.length + 1).replace(/\.ya?ml$/i, '');
    return !name || !reads.closedAgent?.(name);
  }
  if (pathWithinFolder(tree, CONFIG_TREE.skills)) {
    const slug = tree.split('/')[2];
    return (reads.fileRead || writes.has(PROJECT_ACTIONS.PROJECT_SKILL_WRITE)) && !(slug && reads.closedSkill?.(slug));
  }
  return reads.fileRead || writes.has(PROJECT_ACTIONS.PROJECT_FILE_WRITE);
}

/** One principal's facts for the Files tree's config folders: loaded once per request. */
export interface ConfigTreeFacts {
  /** The write actions IAM grants, the read terms as `hidden`, and the principal and its config grants. */
  config: ConfigPathFacts & { access: ConfigAccessFacts };
  /** {@link configTreeReadable} of these facts. */
  readable: (tree: string) => boolean;
}

/**
 * The Files tree's facts: asks IAM (`ask`) each of the three config write
 * actions once, at once; `hidden` is the read terms
 * ({@link configTreeReadable}) of a config path's tree path.
 */
export async function loadConfigTreeFacts(ask: (action: ConfigWriteAction) => Promise<boolean>, reads: ConfigTreeReads, access: ConfigAccessFacts): Promise<ConfigTreeFacts> {
  const actions = [...new Set(Object.values(CONFIG_FOLDER_WRITE))];
  const held = await Promise.all(actions.map(ask));
  const writes = new Set<string>(actions.filter((_, i) => held[i]));
  const readable = (tree: string) => configTreeReadable(tree, writes, reads);
  return { config: { writes, hidden: (path) => !readable(treePath(path, access.root)), access }, readable };
}

/**
 * The level at tree path `tree` of the Files tree: a path a config path maps
 * to ({@link configPathOf}, a file or a folder) takes {@link configAccessLevel}
 * of that path; a top folder takes the rule at its config folder (`/Agents`:
 * the agent folder, `/Skills`: `skills`, `/Config`: the config root, whose
 * action is `project.file.write`) and the grants on it. None for a tree path
 * no config path maps to.
 */
export function configTreeLevel(tree: string, facts: ConfigTreeFacts): PathLevel {
  const { access } = facts.config;
  const path = configPathOf(tree, access.root);
  if (path) return configAccessLevel(path, facts.config, access);
  const folder = configTreeSource(tree, access.root);
  if (folder === null) return 'none';
  const may: ConfigMay = (action) => facts.config.writes.has(action);
  const rule = !facts.readable(tree) ? 'none' : access.kind === 'agent' ? agentRule(may, folder, tree) : roleRule(may, folder, tree);
  const granted = grantLevel(access.grants, tree);
  return RANK[granted] > RANK[rule] ? granted : rule;
}

/**
 * The config path tree path `tree` stands on: a top folder's config folder
 * (`/Agents`: the agent folder beside `root`, `/Skills`: `skills`,
 * `/Config`: `''`, the whole config), else {@link configPathOf}.
 */
export function configTreeSource(tree: string, root: string): string | null {
  if (tree === CONFIG_TREE.agents) return agentFolderOf(root);
  if (tree === CONFIG_TREE.skills) return 'skills';
  if (tree === CONFIG_TREE.config) return '';
  return configPathOf(tree, root);
}
