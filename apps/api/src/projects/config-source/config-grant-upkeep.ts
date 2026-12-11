/**
 * The config grants a saved change keeps in line, with `path_access` on
 * (Drive-style Access Plan A2.3, AD19, AD27, trap T16). Runs after a config
 * volume version is saved (`afterSave`, apply-change.ts), inside the
 * project's config grant lock:
 *
 * - A new agent file `agents/<Y>.yaml`: its creator gets manage on
 *   `/Agents/<Y>.yaml` (`source = 'system'`; for a merged suggestion the
 *   merger, who saves it), and agent Y gets read on its own file (AD19). On
 *   a seeded workspace Y also gets the read-only seed rule once
 *   ({@link SEED_NEW_AGENTS_READ_ONLY}, AD27).
 * - A removed path: the config grants on it and below it go, and so do the
 *   grants on each folder above it that the new version no longer holds (a
 *   skill folder whose last file went); a removed agent's own grants go with
 *   it (its service account's, anywhere). A name used again later starts
 *   with nothing (T16): a new agent's service account (the name's, kept
 *   for it) loses every config grant it still holds before AD19 and AD27
 *   run.
 * - An agent renamed (one agent file removed and one added in the change,
 *   the old agent declared before only, the new one after only): the grants
 *   on its file move to the new file, and the old agent's grants move to the
 *   new agent, whose service account first loses every config grant it still
 *   holds (T16, as for a new agent). Neither AD19 nor AD27 runs for it.
 *
 * Runs while `path_access` is on, and on a seeded workspace while it is off
 * (apply-change.ts `pathAccessState`): the grants stay in line for the day
 * the flag is on again. A failure is logged by the caller and never undoes
 * the save; the next switch to on deletes what it left behind
 * (projects/path-access-seed.ts `pruneStaleConfigGrants`).
 */
import type { AgentGrantMap } from '../../iam/agent-grant-map';
import {
  agentSeedGrants,
  type ConfigGrantRow,
  configGrantsOf,
  listConfigGrants,
  removeConfigGrant,
  setConfigGrant,
  skillsFolderOf,
  treePath,
  withConfigGrantLock,
} from '../../iam/path-access';
import { activeAgentServiceAccountId, ensureAgentServiceAccount } from '../../repositories/service-accounts';
import type { FolderPrincipalType } from '../../drives/folders';
import { agentFilesFolder } from '../agent-files';
import type { ProjectRow } from '../lib/serializers';

/**
 * Decision AD27 (decided 2026-12-11: the recommended answer): a new agent on a seeded
 * workspace also gets the seed rule once, capped at read, so it reads what
 * the agents seeded at the switch read (`/Agents`, and `/Skills` and
 * `/Config` when its list reads files). Off: it reads only its own file
 * (AD19) until someone shares more.
 */
export const SEED_NEW_AGENTS_READ_ONLY = true;

/** The principal a new agent file's manage grant goes to: the person, or the agent's (or service account's) identity. */
export type ConfigCreator = { type: Extract<FolderPrincipalType, 'user' | 'agent'>; id: string };

export interface ConfigGrantUpkeepInput {
  project: Pick<ProjectRow, 'accountId' | 'projectId' | 'metadata'>;
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  /** The paths the change wrote that held no file at its base, and the paths it removed. */
  added: readonly string[];
  removed: readonly string[];
  /** Whether the saved version holds a file or a folder at a config path. */
  exists: (path: string) => Promise<boolean>;
  /** The agents declared at the base and in the saved version. */
  grantsBefore: AgentGrantMap;
  grantsAfter: AgentGrantMap;
  /** Who saved it; null for Kortix itself and for a session that acts as its person (My Kortix). */
  creator: ConfigCreator | null;
  /** The workspace is seeded (`path_access_seed`). */
  seeded: boolean;
}

const sourceOf = (g: ConfigGrantRow): 'manual' | 'system' | 'seed' => (g.source === 'seed' || g.source === 'system' ? g.source : 'manual');

/** Keep the config grants in line with a saved change (module doc). */
export async function keepConfigGrantsInLine(input: ConfigGrantUpkeepInput): Promise<void> {
  const { project, root } = input;
  const folder = `${agentFilesFolder(root)}/`;
  const stemOf = (path: string): string | null => {
    if (!path.startsWith(folder)) return null;
    const name = path.slice(folder.length);
    return /^[^/]+\.ya?ml$/i.test(name) ? name.replace(/\.ya?ml$/i, '') : null;
  };
  const addedAgents = input.added.filter((p) => stemOf(p) !== null);
  const removedAgents = input.removed.filter((p) => stemOf(p) !== null);
  const rename =
    addedAgents.length === 1 && removedAgents.length === 1 && isRename(stemOf(removedAgents[0]!)!, stemOf(addedAgents[0]!)!, input)
      ? { from: removedAgents[0]!, to: addedAgents[0]! }
      : null;
  // A renamed file's grants move (below), never go.
  const gone = (await clearedTreePaths(input)).filter((tree) => !rename || tree !== treePath(rename.from, root));
  // Service accounts made outside the lock: one row each, idempotent.
  const goneAgents = removedAgents.map((p) => stemOf(p)!).filter((name) => !input.grantsAfter.has(name) && (!rename || name !== stemOf(rename.from)));
  const ids = (agentName: string) => ({ accountId: project.accountId, projectId: project.projectId, agentName });
  const goneAccounts = (await Promise.all(goneAgents.map((name) => activeAgentServiceAccountId(ids(name))))).filter((id): id is string => id !== null);
  const renamed = rename
    ? { from: await activeAgentServiceAccountId(ids(stemOf(rename.from)!)), to: await ensureAgentServiceAccount(ids(stemOf(rename.to)!)) }
    : null;
  const fresh = await Promise.all(
    addedAgents
      .filter((p) => p !== rename?.to)
      .map(async (path) => {
        const name = stemOf(path)!;
        const grant = input.grantsAfter.get(name) ?? null;
        // A new agent: declared after and not before. An agent that only moved into its own file keeps its grants.
        const created = grant !== null && !input.grantsBefore.has(name);
        return { tree: treePath(path, root), grant, created, serviceAccountId: grant ? await ensureAgentServiceAccount(ids(name)) : null };
      }),
  );
  const seedLevels =
    SEED_NEW_AGENTS_READ_ONLY && input.seeded
      ? await Promise.all(
          fresh.map(async (f) => (f.grant && f.serviceAccountId ? (await import('../path-access-seed')).agentSeedLevelsOf(project, f.grant, f.serviceAccountId) : null)),
        )
      : fresh.map(() => null);

  await withConfigGrantLock(project.projectId, async () => {
    const set = (path: string, principal: { type: FolderPrincipalType; id: string }, level: 'read' | 'write' | 'manage', source: 'manual' | 'system' | 'seed', grantedBy: string | null = null) =>
      setConfigGrant({ accountId: project.accountId, projectId: project.projectId, path, principal, level, source, grantedBy });
    // T16: what the change removed takes its grants with it.
    for (const g of await configGrantsOf(project.projectId, { paths: gone, principals: goneAccounts })) await removeConfigGrant(project.accountId, g.grantId);
    if (rename) {
      const from = treePath(rename.from, root);
      const to = treePath(rename.to, root);
      // T16: the new name's service account (kept for the name) may still hold grants from an earlier use of it. The
      // renamed agent holds exactly what it moves: those go first, whatever their source.
      if (renamed && renamed.from !== renamed.to) {
        for (const g of await configGrantsOf(project.projectId, { principals: [renamed.to] })) await removeConfigGrant(project.accountId, g.grantId);
      }
      for (const g of await configGrantsOf(project.projectId, { paths: [from] })) {
        await set(`${to}${g.path.slice(from.length)}`, { type: g.principalType, id: g.principalId }, g.level, sourceOf(g));
        await removeConfigGrant(project.accountId, g.grantId);
      }
      if (renamed?.from && renamed.from !== renamed.to) {
        for (const g of await configGrantsOf(project.projectId, { principals: [renamed.from] })) {
          await set(g.path, { type: 'agent', id: renamed.to }, g.level, sourceOf(g));
          await removeConfigGrant(project.accountId, g.grantId);
        }
      }
    }
    // T16: a new agent starts with nothing. Its name may have been used before, and the service account of the name
    // (kept for it) may still hold grants: a remove whose cleanup failed, or one made before the workspace was seeded.
    const created = fresh.flatMap((f) => (f.created && f.serviceAccountId ? [f.serviceAccountId] : []));
    if (created.length > 0) for (const g of await configGrantsOf(project.projectId, { principals: created })) await removeConfigGrant(project.accountId, g.grantId);
    const held = await listConfigGrants(project.projectId);
    for (const [i, f] of fresh.entries()) {
      // AD19: the creator manages the new file; the agent reads its own file.
      if (input.creator && input.creator.id !== f.serviceAccountId) {
        await set(f.tree, input.creator, 'manage', 'system', input.creator.type === 'user' ? input.creator.id : null);
      }
      if (!f.serviceAccountId) continue;
      await set(f.tree, { type: 'agent', id: f.serviceAccountId }, 'read', 'system');
      // AD27: the read-only seed rule, where no other row holds the (agent, path).
      const levels = seedLevels[i];
      if (!levels) continue;
      for (const row of agentSeedGrants(levels, f.tree, true)) {
        if (row.path === f.tree) continue;
        if (held.some((g) => g.principalType === 'agent' && g.principalId === f.serviceAccountId && g.path === row.path)) continue;
        await set(row.path, { type: 'agent', id: f.serviceAccountId }, row.level, 'seed');
      }
    }
  });
}

/** One agent file out and one in, the old agent declared before only, the new one after only. */
function isRename(from: string, to: string, input: Pick<ConfigGrantUpkeepInput, 'grantsBefore' | 'grantsAfter'>): boolean {
  return from !== to && input.grantsBefore.has(from) && !input.grantsAfter.has(from) && input.grantsAfter.has(to) && !input.grantsBefore.has(to);
}

/**
 * The tree paths whose grants a change's removes clear: each removed path,
 * and each folder above one that the saved version no longer holds. The top
 * folders (the agent folder, the skills folder beside the root and the
 * repository's `skills`, the whole config) stay: removing the last skill
 * beside `config/kortix.yaml` clears no `/Skills` grant. `wanted`: only
 * these tree paths are asked (a folder another tree path is not wanted for
 * is never checked), for the write decision's AD37 check
 * (apply-change.ts), which runs before the save.
 */
export async function clearedTreePaths(
  input: Pick<ConfigGrantUpkeepInput, 'removed' | 'root' | 'exists'>,
  wanted: (tree: string) => boolean = () => true,
): Promise<string[]> {
  const keep = new Set([agentFilesFolder(input.root), 'skills', skillsFolderOf(input.root), '']);
  const out = new Set<string>();
  const folders = new Set<string>();
  for (const path of input.removed) {
    const tree = treePath(path, input.root);
    if (wanted(tree)) out.add(tree);
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
      const folder = path.slice(0, at);
      if (!keep.has(folder)) folders.add(folder);
    }
  }
  for (const folder of folders) {
    const tree = treePath(folder, input.root);
    if (wanted(tree) && !(await input.exists(folder))) out.add(tree);
  }
  return [...out];
}
