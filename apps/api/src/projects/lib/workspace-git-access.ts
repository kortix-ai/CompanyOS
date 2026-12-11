/**
 * Owner decision M1 (Drive-style Access Plan A4.5): with `path_access` on,
 * git is admin-only.
 *
 * In view mode ({@link repositoryAccessDecidedByView}: the flag on, the
 * workspace seeded, its config volume serving it) the workspace repository
 * holds every agent, prompt and config file, so a clone would bypass every
 * view. Clone, fetch, pull and push through the Git proxy, the project
 * snapshot, a raw git token and a collaborator invite need manage at the root
 * (`mayUseWorkspaceGit`, iam/path-access.ts): workspace owners and admins. A
 * session or an agent never gets the repository (its box holds its view, A5).
 * People reach files through Files and `kortix config pull` / `kortix config
 * push`.
 *
 * Outside view mode nothing here runs a query: the flag off and an unseeded
 * workspace keep the rule of today. The operation's own IAM action (a
 * person's `project.gitops.push`, a key's scope, a policy condition) is still
 * asked by the caller: M1 only removes access.
 */
import { HTTPException } from 'hono/http-exception';
import type { Actor } from '../../iam/actor';
import { GIT_NEEDS_MANAGE_CODE, GIT_NEEDS_MANAGE_MESSAGE, loadRootAccessFacts, mayUseWorkspaceGit } from '../../iam/path-access';
import { repositoryAccessDecidedByView, type ViewedProject } from './session-repository-access';

export { GIT_NEEDS_MANAGE_CODE, GIT_NEEDS_MANAGE_MESSAGE };

/** May `actor` use the workspace repository of `project` in view mode? True outside view mode, with no query. */
export async function workspaceGitAllowed(actor: Actor, project: ViewedProject): Promise<boolean> {
  if (!(await repositoryAccessDecidedByView(project))) return true;
  return mayUseWorkspaceGit(await loadRootAccessFacts(actor, project.projectId, project.manifestPath ?? 'kortix.yaml'));
}

/** The `403 git_needs_manage` refusal of a route; Hono renders its JSON body. */
export class GitNeedsManageError extends HTTPException {
  readonly code = GIT_NEEDS_MANAGE_CODE;
  constructor() {
    super(403, {
      message: GIT_NEEDS_MANAGE_MESSAGE,
      res: new Response(JSON.stringify({ error: GIT_NEEDS_MANAGE_MESSAGE, code: GIT_NEEDS_MANAGE_CODE, status: 403 }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    });
  }
}

/** Throws {@link GitNeedsManageError} when {@link workspaceGitAllowed} refuses `actor`. */
export async function assertWorkspaceGitAllowed(actor: Actor, project: ViewedProject): Promise<void> {
  if (!(await workspaceGitAllowed(actor, project))) throw new GitNeedsManageError();
}
