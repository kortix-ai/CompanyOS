/**
 * The write gates of the config routes (Drive-style Access Plan PR4, design
 * §4): what a route asks before it builds a config change.
 *
 * With `path_access` off, or while git serves the workspace, a gate asserts
 * each write action it asserted before, in the same order, with the same
 * call: the answers and the queries are today's.
 *
 * With `path_access` on and the config volume serving the workspace, a gate
 * is "level ≥ read on the target": a caller whose action IAM refuses passes
 * when their level reads every target path (`routeReadLevel`,
 * iam/path-access.ts), and the save decides between a save and a suggestion
 * (`decideWrite`). A caller who reads no target gets the action's 403, as
 * before. The flag and the volume are read only after an action is refused.
 */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { actorOf, type Actor } from '../../iam/actor';
import { authorize } from '../../iam/authorize';
import {
  agentFileLevel,
  configRouteGateActions,
  loadConfigPrincipal,
  pathLevelAtLeast,
  routeReadLevel,
  treePath,
  type ConfigRouteGate,
} from '../../iam/path-access';
import type { AppEnv } from '../../types';
import { personSuggests } from '../held-changes';
import { assertProjectCapability, SESSION_REPOSITORY_ACCESS_DENIED } from './access';
import { servedConfigVolumeHead } from './config-volume-head';
import { loadProjectRow } from './project-access';
import type { ProjectRow } from './serializers';

/** The `code` of a 403's body, read from a clone (reading `err.res` itself would leave the 403 unsendable). */
async function refusalCode(err: HTTPException): Promise<unknown> {
  const body = (await err.res?.clone().json().catch(() => null)) as { code?: unknown } | null;
  return body?.code;
}

/** Whether the level decides `project`'s config writes: `path_access` on (no query) and the config volume serves it. */
async function levelDecides(project: ProjectRow): Promise<boolean> {
  return personSuggests(project) && (await servedConfigVolumeHead(project)) !== null;
}

/** Whether `actor` reads every tree path of `targets` in `project` (`routeReadLevel`). No target: false. */
async function readsEveryTarget(actor: Actor, projectId: string, targets: readonly string[]): Promise<boolean> {
  if (targets.length === 0) return false;
  const { grants } = await loadConfigPrincipal(actor, projectId);
  const needsFiles = targets.some((tree) => !pathLevelAtLeast(routeReadLevel(tree, false, grants), 'read'));
  const readsFiles = needsFiles ? (await authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, { type: 'project', id: projectId })).allowed : false;
  return targets.every((tree) => pathLevelAtLeast(routeReadLevel(tree, readsFiles, grants), 'read'));
}

/**
 * Assert route gate `gate` of a config write in `loaded`'s workspace (see the
 * header). `targets`: the tree paths the write changes (`/Agents/<n>.yaml`,
 * `/Skills/<slug>`, `/Config/<path>`), read only after an action is refused;
 * empty or null: the action's 403 stands. Throws the first refused action's
 * 403 unless the level decides and reads every target.
 */
export async function assertConfigWriteGate(
  c: Context<AppEnv>,
  loaded: { userId: string; row: ProjectRow },
  gate: ConfigRouteGate,
  targets: () => Promise<readonly string[] | null> | readonly string[] | null,
): Promise<void> {
  const { row } = loaded;
  for (const action of configRouteGateActions(gate)) {
    try {
      await assertProjectCapability(c, loaded.userId, row.accountId, row.projectId, action);
    } catch (err) {
      // Only IAM's refusal of the action is open to the level: an agent session's repository gate refuses as before.
      if (!(err instanceof HTTPException) || err.status !== 403 || (await refusalCode(err)) === SESSION_REPOSITORY_ACCESS_DENIED) throw err;
      if (!(await levelDecides(row))) throw err;
      const trees = await targets();
      if (!trees || !(await readsEveryTarget(await actorOf(c, row.accountId), row.projectId, trees))) throw err;
      // The level reads every target: the save decides. The later actions of the gate are not asked.
      return;
    }
  }
}

/** The tree path of config path `configPath` in `project` (`treePath`, its root manifest's folder). */
export function configTreeOf(project: Pick<ProjectRow, 'manifestPath'>, configPath: string): string {
  return treePath(configPath, project.manifestPath || 'kortix.yaml');
}

/**
 * The connector access gate of agent `agentName` (a change of its permission
 * lines outside its file, AD13), after the route's own assert of
 * `AGENT_FILE_MANAGE_ACTION` refused with 403: with `path_access` on and the
 * config volume serving the workspace, a config grant of manage on
 * `/Agents/<agentName>.yaml` passes it (`agentFileLevel`). Anything else: the
 * 403 stands. The project row and the grants are read only on that 403.
 */
export async function managesAgentFileByGrant(actorIn: (accountId: string) => Promise<Actor>, projectId: string, agentName: string): Promise<boolean> {
  const row = await loadProjectRow(projectId);
  if (!row || !(await levelDecides(row))) return false;
  const { grants } = await loadConfigPrincipal(await actorIn(row.accountId), projectId);
  return agentFileLevel(agentName, false, grants) === 'manage';
}
