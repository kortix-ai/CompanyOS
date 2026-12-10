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
 */
import {
  adminReaches,
  type FolderGrant,
  type FolderSubject,
  grantCounts,
  grantCovers,
  grantReaches,
  maxFolderAccess,
  NO_PRIVATE_CHANNEL_FOLDERS,
} from '../drives/folders';
import { type ConfigFolder, configFolderOf } from '../shared/config-folders';
import { PROJECT_ACTIONS } from './actions';
import type { Verdict } from './authorize';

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
