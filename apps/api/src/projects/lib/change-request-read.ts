/**
 * The one read test for a change request. GET, the diff and the merge
 * preview resolve the request through it, and so does every action on one
 * request: merge, revert, close, reopen, edit and request-changes. An action
 * never reaches, nor answers with, a request its caller may not read. Also
 * the caller's agent and skill scope over a held config change
 * ({@link heldChangeScope}), which its diff and its merge ask.
 *
 * A request reads its two branches, so it is readable only when the caller
 * may open both (`refsVisible`). A session branch is named by its session id;
 * the file, commit and eval routes read a branch of a session the caller may
 * not open as a ref that does not exist, and session create refuses it as a base.
 *
 * With `path_access` on (Drive-style Access Plan AD17), a person's
 * suggestion (held-changes.ts, `held:person`) is read also by every person who
 * may accept it: write on every held path (`acceptsHeldPaths`), or who merged
 * it. Everyone else gets 404, as for a request that does not exist. Flag off,
 * the read test and its queries are today's.
 *
 * Its own module, not a route file: both change request route files call it,
 * and a route module never imports another route module.
 */
import { changeRequests } from '@kortix/db';
import { and, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { acceptsHeldPaths, loadSuggestionAccepter, type SuggestionAccepter } from '../../iam/path-access';
import { isProjectSessionPrincipal } from '../../middleware/agent-scope';
import { changeRequestRowsVisible, getCrById } from '../change-requests';
import { actsAsPerson, isPersonSuggestion, PERSON_HELD_HEAD_REF, personSuggestionPaths, personSuggests, type HeldScope } from '../held-changes';
import { assertProjectCapability } from './access';
import { denierFromConfig, resourceDeniersAtVersions, resourceScopeApplies } from './project-resources';
import { projectReadView, type ProjectReadView } from './project-read-view';

type Loaded = Parameters<typeof projectReadView>[1];
type ChangeRequestRow = typeof changeRequests.$inferSelect;

/**
 * A change request this caller may read: `project.gitops.read`, and for a
 * non-manager only a CR they opened or whose origin session they may open;
 * for every caller, only a CR whose base and head branches they may open.
 * Null answers 404, the same as a CR that does not exist.
 */
export async function readableCr(
  c: Parameters<typeof projectReadView>[0],
  loaded: Parameters<typeof projectReadView>[1],
  crId: string,
) {
  const projectId = loaded.row.projectId;
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
  const cr = await getCrById(crId, projectId);
  if (!cr) return null;
  const view = await projectReadView(c, loaded);
  if (!(await view.allows({ sessionId: cr.originSessionId, createdBy: cr.createdBy })) && !(await acceptsSuggestion(c, loaded, view, cr))) return null;
  return (await view.refsVisible(cr.baseRef, cr.headRef)) ? cr : null;
}

/**
 * The same read test over many requests, as SQL (`changeRequestRowsVisible`):
 * what an answer about other requests may name. Undefined: the full view.
 */
export async function changeRequestReadFilter(
  c: Parameters<typeof projectReadView>[0],
  loaded: Parameters<typeof projectReadView>[1],
): Promise<SQL | undefined> {
  return changeRequestVisibleTo(c, loaded, await projectReadView(c, loaded));
}

/**
 * The requests the caller reads, as SQL, under `view` (`changeRequestRowsVisible`):
 * with `path_access` on, a person outside the full view also reads the
 * suggestions they may accept or merged. One query for the held paths of the
 * project's suggestions and the caller's facts once, never one per request.
 * Undefined: the full view.
 */
export async function changeRequestVisibleTo(c: Context, loaded: Loaded, view: ProjectReadView): Promise<SQL | undefined> {
  const visible = changeRequestRowsVisible(view);
  if (!visible || !readsSuggestions(c, loaded, view)) return visible;
  const held = await personSuggestionPaths(loaded.row.projectId, loaded.userId);
  const accepter = held.size > 0 ? await accepterOf(c, loaded) : null;
  const accepted = accepter ? [...held].filter(([, paths]) => acceptsHeldPaths(paths, accepter)).map(([crId]) => crId) : [];
  const mine = eq(changeRequests.mergedBy, loaded.userId);
  const suggestion = and(eq(changeRequests.headRef, PERSON_HELD_HEAD_REF), isNull(changeRequests.originSessionId));
  return or(visible, and(suggestion, accepted.length > 0 ? or(mine, inArray(changeRequests.crId, accepted)) : mine));
}

/**
 * Whether the AD17 read applies to the caller: `path_access` on (no query), a
 * person (a session token or a PAT no session binds), outside the full view.
 */
function readsSuggestions(c: Context, loaded: Loaded, view: Pick<ProjectReadView, 'full'>): boolean {
  return !view.full && personSuggests(loaded.row) && actsAsPerson(loaded.actor) && !isProjectSessionPrincipal(c);
}

// replica-local: one entry per request, keyed by its context; released with it.
const accepters = new WeakMap<Context, Promise<SuggestionAccepter>>();

/** The caller's {@link SuggestionAccepter}, loaded once per request. */
function accepterOf(c: Context, loaded: Loaded): Promise<SuggestionAccepter> {
  let accepter = accepters.get(c);
  if (!accepter) {
    accepter = loadSuggestionAccepter(loaded.actor, loaded.row.projectId, loaded.row.manifestPath || 'kortix.yaml');
    accepters.set(c, accepter);
  }
  return accepter;
}

/** Whether the caller reads person suggestion `cr` because they may accept it (AD17) or merged it. Flag off, or any other request: false, no query. */
async function acceptsSuggestion(c: Context, loaded: Loaded, view: ProjectReadView, cr: ChangeRequestRow): Promise<boolean> {
  if (!isPersonSuggestion(cr) || !readsSuggestions(c, loaded, view)) return false;
  if (cr.mergedBy === loaded.userId) return true;
  const paths = (await personSuggestionPaths(loaded.row.projectId, loaded.userId, cr.crId)).get(cr.crId) ?? [];
  return paths.length > 0 && acceptsHeldPaths(paths, await accepterOf(c, loaded));
}

/**
 * The caller's agent and skill scope over a held config change
 * (held-changes.ts): the scope helpers of the file routes and the config
 * version routes, bound to this request. The held-change code decides what
 * the diff leaves out and when the merge answers 404, with one rule for
 * both, so a merge never lands a path its diff hides.
 */
export function heldChangeScope(loaded: Parameters<typeof projectReadView>[1]): HeldScope {
  // The request's own actor: a service account bearer stays a service account.
  const ctx = { actor: loaded.actor, projectId: loaded.row.projectId, row: loaded.row };
  return {
    applies: () => resourceScopeApplies(ctx),
    versions: (head, refs, max) => resourceDeniersAtVersions(ctx, head, refs, max),
    config: (declared) => denierFromConfig(declared, ctx),
  };
}
