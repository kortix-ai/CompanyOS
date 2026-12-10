/**
 * The seed of Drive-style access (Drive-style Access Plan A2.3, decision
 * AD11): each agent's live config rule, frozen into config grants.
 *
 * With `path_access` on and the workspace seeded, an agent's level at a
 * config path is its config grants only (`configAccessLevel`,
 * iam/path-access.ts): its `kortix_permissions` no longer move a path (T10).
 * The seed writes the grants that give every declared agent the level its
 * live rule gives it now, so nothing changes at the switch:
 * - `/Agents`: manage with `project.agent.write` and automerge, else read;
 * - `/Agents/<agent>.yaml`: read (the agent's own file, AD19);
 * - `/Skills`: write with `project.skill.write` and automerge, read with
 *   `project.file.read`, else none;
 * - `/Config`: the same with `project.file.write`.
 * "May" is IAM's answer for the agent (`agentPrincipalMay`: its list ∩ its
 * ceiling); automerge is the flag `change_request_automerge` and
 * `project.config.automerge` (trap T3: an agent held today stays held).
 *
 * Runs in the switch of `path_access` to on, after the split and before the
 * flag write (feature-flags/write.ts): a failure keeps the flag off. Runs on
 * every off→on. The operator script `apps/api/scripts/path-access-seed.ts`
 * runs it once for a workspace that is on already.
 *
 * Idempotent, inside the project's config grant lock: it upserts the rows it
 * derives (`source = 'seed'`), deletes the seed rows it no longer derives
 * (an agent removed, a level gone), and never touches a (principal, path)
 * that holds a row of another source: a person's share (`manual`) or a row
 * Kortix wrote for an agent's creator (`system`) (T20). A second run changes
 * nothing. It deletes the grants of any source that hold nothing any more
 * ({@link pruneStaleConfigGrants}). Then it writes the project marker
 * `path_access_seed = { version, at }`: without it the live agent rule
 * stays (T12).
 *
 * My Kortix is not seeded: it acts as its person, capped at read (OQ1).
 */
import { isMyKortixAgentName } from '@kortix/shared';
import { toLegacyAction } from '@kortix/shared/workspace-actions';
import { eq } from 'drizzle-orm';
import type { AgentGrant } from '@kortix/db';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { agentPrincipalMay } from '../iam/authorize';
import { PROJECT_ACTIONS } from '../iam/actions';
import {
  type AgentSeedLevels,
  agentSeedGrants,
  agentSeedLevels,
  CONFIG_PATH_ACTION_WARNING,
  CONFIG_TREE,
  configTreeSource,
  listConfigGrants,
  PATH_ACCESS_SEED_KEY,
  pathAccessSeedOf,
  pathDecidingActions,
  removeConfigGrant,
  setConfigGrant,
  treePath,
  withConfigGrantLock,
} from '../iam/path-access';
import { logger } from '../lib/logger';
import { activeAgentServiceAccountId, agentsOfServiceAccounts, ensureAgentServiceAccount } from '../repositories/service-accounts';
import { metadataMerge, projectsView, updateProjectRows } from '../workspaces/rows';
import { agentFilePath } from './agent-files';
import { AgentSplitRefusedError } from './agent-split';
import { grantsByAgent, grantsOfManifestText } from './agents/grants';
import { loadProjectAgents } from './agents/parse';
import { configReaderAt } from './config-source';
import { findConfigVolume, statConfigPath } from './config-volume';
import { servedConfigVolumeHead } from './lib/config-volume-head';
import type { ProjectRow } from './lib/serializers';

/** What one seed did, or (dry run) would do. */
export interface PathAccessSeedResult {
  /** The config volume version the agents were read at. */
  version: string;
  /** The agents seeded (My Kortix excluded). */
  agents: number;
  inserted: number;
  /** Seed rows whose level changed. */
  updated: number;
  /** Seed rows no longer derived (an agent removed, a level gone). */
  deleted: number;
  /** (agent, path) pairs a row of another source holds: left as they are (T20). */
  kept: number;
  /**
   * Grants of any source deleted as stale ({@link pruneStaleConfigGrants}):
   * on a path the config no longer holds, or to an agent it no longer
   * declares.
   */
  pruned: number;
  /** False for a dry run: nothing was written, no service account made. */
  applied: boolean;
}

/** One agent's derived rows: its service account (null in a dry run before it has one) and each (path, level). */
interface AgentSeed {
  agent: string;
  serviceAccountId: string | null;
  levels: AgentSeedLevels;
  rows: Array<{ path: string; level: 'read' | 'write' | 'manage' }>;
}

/**
 * The seed levels of one agent, read now: IAM's answer for it as its
 * service account (`agentPrincipalMay`) and the automerge term.
 */
export async function agentSeedLevelsOf(
  project: Pick<ProjectRow, 'accountId' | 'projectId' | 'metadata'>,
  grant: AgentGrant,
  serviceAccountId: string | null,
): Promise<AgentSeedLevels> {
  const may = await agentPrincipalMay({ accountId: project.accountId, projectId: project.projectId, serviceAccountId, grant });
  const automerge = resolveFeatureFlag(project.metadata, 'change_request_automerge') && may(PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE);
  return agentSeedLevels(may, automerge);
}

/**
 * Seed `project` (module doc). `apply: false` is a dry run: the counts only,
 * nothing written, no service account made (an agent without one is read
 * with the default ceiling, which is what binds it until a role is bound).
 */
export async function seedPathAccess(project: ProjectRow, opts: { apply?: boolean; now?: Date } = {}): Promise<PathAccessSeedResult> {
  const apply = opts.apply !== false;
  const version = await servedConfigVolumeHead(project);
  if (!version) {
    // The switch's answer, as the split's (`agentSplitHttpAnswer`): the split refuses first in the switch.
    throw new AgentSplitRefusedError(
      'path_access_seed_no_volume_head',
      409,
      'The config volume of this workspace holds no version yet, so there is no agent to give access to. Import the config first, then turn path_access on.',
    );
  }
  // The manifest at that version, imports merged: a manifest that does not read throws, and the flag stays off.
  const found = await (await configReaderAt(project, version, { gitAuth: 'none' })).readManifestFile({ strictRef: true });
  const root = found?.path ?? 'kortix.yaml';
  const seeds: AgentSeed[] = [];
  const declared = grantsOfManifestText(found?.content ?? null);
  for (const [agent, grant] of declared) {
    if (isMyKortixAgentName(agent)) continue;
    const ids = { accountId: project.accountId, projectId: project.projectId, agentName: agent };
    const serviceAccountId = apply ? await ensureAgentServiceAccount(ids) : await activeAgentServiceAccountId(ids);
    const levels = await agentSeedLevelsOf(project, grant, serviceAccountId);
    seeds.push({ agent, serviceAccountId, levels, rows: agentSeedGrants(levels, treePath(agentFilePath(root, agent), root)) });
  }
  const at = (opts.now ?? new Date()).toISOString();
  const run = async (): Promise<PathAccessSeedResult> => {
    const counts = await writeSeedRows(project, seeds, apply);
    const pruned = await pruneStaleConfigGrants(project, { version, root, agents: new Set(declared.keys()) }, apply);
    if (apply) {
      await updateProjectRows(eq(projectsView.projectId, project.projectId), { metadata: metadataMerge({ [PATH_ACCESS_SEED_KEY]: { version, at } }) });
    }
    return { version, agents: seeds.length, ...counts, pruned, applied: apply };
  };
  const result = apply ? await withConfigGrantLock(project.projectId, run) : await run();
  logger.info(
    `[path-access-seed] project ${project.projectId}${apply ? '' : ' (dry run)'}: ${result.agents} agent(s) at ${version}; ${result.inserted} grant(s) added, ${result.updated} changed, ${result.deleted} removed, ${result.kept} kept as a person set them, ${result.pruned} stale grant(s) pruned`,
  );
  return result;
}

/** Upsert the derived seed rows, delete the stale ones, skip a (principal, path) that holds another source's row. */
async function writeSeedRows(project: ProjectRow, seeds: AgentSeed[], apply: boolean): Promise<Pick<PathAccessSeedResult, 'inserted' | 'updated' | 'deleted' | 'kept'>> {
  const counts = { inserted: 0, updated: 0, deleted: 0, kept: 0 };
  const existing = await listConfigGrants(project.projectId);
  const key = (principalId: string, path: string) => `${principalId}|${path}`;
  const at = new Map<string, typeof existing>();
  for (const g of existing) {
    if (g.principalType !== 'agent') continue;
    const k = key(g.principalId, g.path);
    at.set(k, [...(at.get(k) ?? []), g]);
  }
  const derived = new Set<string>();
  for (const seed of seeds) {
    for (const row of seed.rows) {
      const here = seed.serviceAccountId ? (at.get(key(seed.serviceAccountId, row.path)) ?? []) : [];
      if (seed.serviceAccountId) derived.add(key(seed.serviceAccountId, row.path));
      if (here.some((g) => g.source !== 'seed')) {
        counts.kept++;
        continue;
      }
      const same = here.find((g) => g.level === row.level);
      if (same && here.length === 1) continue;
      if (here.length > 0) counts.updated++;
      else counts.inserted++;
      if (!apply || !seed.serviceAccountId) continue;
      await setConfigGrant({
        accountId: project.accountId,
        projectId: project.projectId,
        path: row.path,
        principal: { type: 'agent', id: seed.serviceAccountId },
        level: row.level,
        source: 'seed',
        grantedBy: null,
      });
    }
  }
  for (const g of existing) {
    if (g.source !== 'seed' || g.principalType !== 'agent' || derived.has(key(g.principalId, g.path))) continue;
    counts.deleted++;
    if (apply && g.grantId) await removeConfigGrant(project.accountId, g.grantId);
  }
  return counts;
}

/**
 * Delete the config grants of `project`, of any source, that no longer hold
 * anything (trap T16), so the switch to on starts from what the config holds
 * at `at.version`:
 * - a grant on a tree path the config does not hold (not a top folder, and
 *   no file or folder at its config path): a path removed while the flag was
 *   off, or a remove whose cleanup failed;
 * - a grant to an agent's service account whose agent the manifest does not
 *   declare (or that is another workspace's): a name removed while the flag
 *   was off keeps no grant for the day it is used again. My Kortix is
 *   never declared and keeps its grants. A service account of no agent (a
 *   bot that created an agent file) keeps its grants.
 * Returns the number deleted, or (dry run) that would be.
 */
export async function pruneStaleConfigGrants(
  project: Pick<ProjectRow, 'accountId' | 'projectId'>,
  at: { version: string; root: string; agents: ReadonlySet<string> },
  apply: boolean,
): Promise<number> {
  const grants = await listConfigGrants(project.projectId);
  if (grants.length === 0) return 0;
  const tops = new Set<string>(Object.values(CONFIG_TREE));
  const cv = await findConfigVolume(project.projectId);
  const held = new Map<string, boolean>();
  for (const path of new Set(grants.map((g) => g.path))) {
    const source = tops.has(path) ? '' : configTreeSource(path, at.root);
    // No config volume to ask: only a path no config file maps to is stale.
    held.set(path, source === '' || (source !== null && (!cv || (await statConfigPath(cv, source, at.version)) !== null)));
  }
  const agents = await agentsOfServiceAccounts(project.accountId, [...new Set(grants.filter((g) => g.principalType === 'agent').map((g) => g.principalId))]);
  const undeclared = (id: string) => {
    const agent = agents.get(id);
    return !!agent && (agent.projectId !== project.projectId || (!at.agents.has(agent.agentName) && !isMyKortixAgentName(agent.agentName)));
  };
  const stale = grants.filter((g) => g.grantId && (!held.get(g.path) || (g.principalType === 'agent' && undeclared(g.principalId))));
  if (apply) for (const g of stale) await removeConfigGrant(project.accountId, g.grantId!);
  return stale.length;
}

/**
 * The manifest validator's warnings on a seeded workspace (`path_access` on
 * and `path_access_seed` set): an agent whose `kortix_permissions` in `raw`
 * adds `project.agent.write`, `project.skill.write`, `project.file.write` or
 * `project.config.automerge` over what the served config declares for it
 * (every one of them for a new agent, all of them for `all`). Those actions
 * no longer open an agent's config paths there: its config grants do (T10).
 * Empty on any other workspace, with no read.
 */
export async function seededPermissionWarnings(project: ProjectRow, raw: string): Promise<Array<{ path: string; message: string; severity: 'warning' }>> {
  if (!resolveFeatureFlag(project.metadata, 'path_access') || pathAccessSeedOf(project.metadata) === null) return [];
  const proposed = grantsOfManifestText(raw);
  if (proposed.size === 0) return [];
  const served = grantsByAgent(await loadProjectAgents(project));
  const warnings: Array<{ path: string; message: string; severity: 'warning' }> = [];
  for (const [agent, grant] of proposed) {
    if (isMyKortixAgentName(agent)) continue;
    const was = served.get(agent);
    const before = new Set(was ? pathDecidingActions(was.permissions, toLegacyAction) : []);
    for (const action of pathDecidingActions(grant.permissions, toLegacyAction)) {
      if (!before.has(action)) warnings.push({ path: `agents.${agent}.kortix_permissions`, message: `${action}: ${CONFIG_PATH_ACTION_WARNING}.`, severity: 'warning' });
    }
  }
  return warnings;
}
