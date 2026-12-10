/**
 * Sharing a path of the config tree (Drive-style Access Plan A2.5, decision
 * AD18), for the Drive access routes (drives/routes.ts) while `path_access`
 * is on: `/Agents`, `/Skills`, `/Config` and every path below them.
 *
 * - A share is a config grant (`object_type = 'config'`, iam/path-access.ts
 *   `setConfigGrant`), to a person, a team or an agent, at read, write or
 *   manage. Never a Files grant (T7).
 * - Who may share: a principal with manage at the path, or a workspace owner
 *   or admin. A session never shares (the route refuses it first).
 * - The path must exist at the config head: a file or a folder the served
 *   version holds, or a top folder of the tree.
 * - The listing shows the grants on the path and on every folder above it,
 *   and the role rule as "general access", computed per request and never
 *   stored (like `/Project`): who holds the path's write action gets write
 *   (manage in `/Agents`), everyone else with project access reads it.
 * - Removing an agent's grant that would leave the agent below read at the
 *   path is refused (409 `agent_view_follows_release`, T15): a session reads
 *   the config of its release, which ignores a read revoke until A5.
 */
import type { Actor } from '../iam/actor';
import { PROJECT_ACTIONS } from '../iam/actions';
import { authorize, workspaceRoleFor } from '../iam/authorize';
import {
  CONFIG_TREE,
  type ConfigGrantRow,
  type ConfigWriteAction,
  configTreeSource,
  configRoleRuleLevel,
  configShareLevel,
  configTreeWriteAction,
  grantLevel,
  listConfigGrants,
  loadConfigPrincipal,
  pathAccessSeedOf,
  type PathLevel,
  removeConfigGrant,
  setConfigGrant,
  withConfigGrantLock,
} from '../iam/path-access';
import { pathWithinFolder, type FolderLevel, type FolderPrincipalType } from '../drives/folders';
import { findConfigVolume, statConfigPath } from './config-volume';
import { servedConfigVolumeHead } from './lib/config-volume-head';
import { loadProjectRow } from './lib/project-access';

/** What the caller sees and may do at one config tree path. */
export interface ConfigShareView {
  /** The served config holds the path (a top folder always). */
  exists: boolean;
  /** The caller's level there: its rule and its grants. */
  level: PathLevel;
  /** A workspace owner or admin: shares every config path (AD18). */
  ownerOrAdmin: boolean;
  /** The config grants on the path and on every folder above it. */
  grants: ConfigGrantRow[];
  /** The role rule at the path: who holds `action` has `level`; everyone else with project access reads. */
  general: { action: ConfigWriteAction; level: 'manage' | 'write' };
}

/** The caller's view of tree path `tree` of `projectId`'s config ({@link ConfigShareView}). */
export async function configShareView(actor: Actor, projectId: string, tree: string): Promise<ConfigShareView> {
  const row = await loadProjectRow(projectId);
  const root = row?.manifestPath ?? 'kortix.yaml';
  const action = configTreeWriteAction(tree, root);
  const general = { action, level: configRoleRuleLevel(tree) };
  if (!row) return { exists: false, level: 'none', ownerOrAdmin: false, grants: [], general };
  const project = { type: 'project' as const, id: projectId };
  const [exists, principal, writes, reads, role, all] = await Promise.all([
    configTreeExists(row, tree, root),
    loadConfigPrincipal(actor, projectId),
    authorize(actor, action, project),
    authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, project),
    workspaceRoleFor(actor, projectId),
    listConfigGrants(projectId),
  ]);
  const seeded = pathAccessSeedOf(row.metadata) !== null;
  const may = (a: string) => (a === action && writes.allowed) || (a === PROJECT_ACTIONS.PROJECT_FILE_READ && reads.allowed);
  const raw = configShareLevel(tree, root, may, { ...principal, seeded });
  // A session that acts as its person (My Kortix) reads at most (OQ1).
  const level: PathLevel = principal.kind === 'borrowed' && raw !== 'none' ? 'read' : raw;
  return {
    exists,
    level,
    ownerOrAdmin: role === 'owner' || role === 'admin',
    grants: all.filter((g): g is ConfigGrantRow => g.grantId !== undefined && g.source !== undefined && pathWithinFolder(tree, g.path)),
    general,
  };
}

/** A top folder of the tree, or a file or folder the served config version holds. */
async function configTreeExists(row: NonNullable<Awaited<ReturnType<typeof loadProjectRow>>>, tree: string, root: string): Promise<boolean> {
  const path = configTreeSource(tree, root);
  if (path === null) return false;
  const head = await servedConfigVolumeHead(row);
  if (!head) return false;
  if ((Object.values(CONFIG_TREE) as string[]).includes(tree)) return true;
  const cv = await findConfigVolume(row.projectId);
  return !!cv && (await statConfigPath(cv, path, head)) !== null;
}

/** Share tree path `path` with one principal at `level` (a person's share: `source = 'manual'`). The caller checked who may. */
export async function shareConfigPath(input: {
  accountId: string;
  projectId: string;
  path: string;
  principal: { type: FolderPrincipalType; id: string };
  level: FolderLevel;
  grantedBy: string;
}): Promise<string> {
  return withConfigGrantLock(input.projectId, () => setConfigGrant({ ...input, source: 'manual' }));
}

/** The config grant `grantId` of `projectId`, or null. */
export async function configGrantById(projectId: string, grantId: string): Promise<ConfigGrantRow | null> {
  const grant = (await listConfigGrants(projectId)).find((g) => g.grantId === grantId);
  return grant?.grantId && grant.source !== undefined ? (grant as ConfigGrantRow) : null;
}

/**
 * T15: removing agent grant `grant` would leave its agent below read at the
 * grant's path. Only on a seeded workspace, where the agent's grants are its
 * whole level; before the seed its live rule reads every path.
 */
export async function removalDropsAgentRead(projectId: string, grant: ConfigGrantRow): Promise<boolean> {
  if (grant.principalType !== 'agent') return false;
  const row = await loadProjectRow(projectId);
  if (!row || pathAccessSeedOf(row.metadata) === null) return false;
  const own = (await listConfigGrants(projectId)).filter((g) => g.principalType === 'agent' && g.principalId === grant.principalId);
  return grantLevel(own, grant.path) !== 'none' && grantLevel(own.filter((g) => g.grantId !== grant.grantId), grant.path) === 'none';
}

/** Remove config grant `grantId`. The caller checked who may and T15. */
export async function unshareConfigGrant(accountId: string, projectId: string, grantId: string): Promise<void> {
  await withConfigGrantLock(projectId, () => removeConfigGrant(accountId, grantId));
}
