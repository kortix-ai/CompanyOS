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
 * Only a role's refusal of a person or an agent session is open to the
 * level ({@link LEVEL_DECIDES_REASONS}): a token's own scope, a workspace
 * key bound elsewhere, a service account or a bot key keeps its 403.
 */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { actorOf, type Actor } from '../../iam/actor';
import { authorize } from '../../iam/authorize';
import {
  configRouteGateActions,
  loadConfigPrincipal,
  pathLevelAtLeast,
  routeReadLevel,
  treePath,
  type ConfigRouteGate,
} from '../../iam/path-access';
import type { AppEnv } from '../../types';
import { personSuggests } from '../held-changes';
import { assertProjectCapability } from './access';
import { servedConfigVolumeHead } from './config-volume-head';
import type { ProjectRow } from './serializers';

/**
 * The refusals a level may lift: a role that lacks the action, for a person
 * (their project or account role; `no_project_membership`: no system
 * project role, and no custom role holds the action) or an agent session
 * (its grant, the role bound to its service account). Every other refusal (a
 * token's scope, `token_out_of_scope`, the repository gate of a session)
 * stands.
 */
const LEVEL_DECIDES_REASONS: ReadonlySet<unknown> = new Set([
  'project_role_insufficient',
  'no_project_membership',
  'account_role_insufficient',
  'agent_scope_insufficient',
  'agent_ceiling_insufficient',
  'service_account_scope_insufficient',
]);

/** Whether `actor` is a person (a session token or a personal access token) or an agent session: who may suggest. */
function suggests(actor: Actor): boolean {
  const kind = actor.credential.kind;
  if (kind === 'jwt' || kind === 'pat') return true;
  // A bot key names a service account and no session.
  return kind === 'agent_session' && !actor.credential.serviceAccountKey;
}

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
      // Only a role's refusal of a person or an agent session is open to the level (LEVEL_DECIDES_REASONS).
      if (!(err instanceof HTTPException) || err.status !== 403 || !LEVEL_DECIDES_REASONS.has(await refusalCode(err))) throw err;
      if (!(await levelDecides(row))) throw err;
      const actor = await actorOf(c, row.accountId);
      if (!suggests(actor)) throw err;
      const trees = await targets();
      if (!trees || !(await readsEveryTarget(actor, row.projectId, trees))) throw err;
      // The level reads every target: the save decides. The later actions of the gate are not asked.
      return;
    }
  }
}

/** The tree path of config path `configPath` in `project` (`treePath`, its root manifest's folder). */
export function configTreeOf(project: Pick<ProjectRow, 'manifestPath'>, configPath: string): string {
  return treePath(configPath, project.manifestPath || 'kortix.yaml');
}
