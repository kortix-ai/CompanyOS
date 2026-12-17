/**
 * THE canonical authorization engine. One function, one fixed precedence, ten
 * steps, reading only the canonical stores.
 *
 * REPLACES `iam/engine-v2.ts` (authorizeV2, resolveActorV2, loadProjectRoleRows,
 * deriveEffectiveProjectRole, customPolicyAllows, computeTokenScope,
 * agentGrantGates, listAccessibleProjectsV2, filterAccessibleProjectResources),
 * `projects/access.ts` (effectiveProjectRole, the retired roleAllows,
 * foldEffectiveProjectAccess) and `iam/resource-grants.ts`'s fold
 * (isProjectResourceUsableByMember, isResourceAccessible, …) — four independent
 * copies of the max-role fold and three parallel permission vocabularies.
 *
 * WHAT IT READS
 *   kortix.role_assignments  every grant: membership, project roles, group
 *                            grants, custom-role bindings, object grants
 *   kortix.iam_roles         (canonical name: kortix.roles) system + custom roles
 *   kortix.iam_role_actions  (canonical name: kortix.role_permissions)
 *   kortix.permissions       the action catalog + its scope classifier
 *   kortix.object_policies   the unscoped-object default, per object type
 *
 * WHAT IT ALSO READS, AND WHY THAT IS NOT A LEGACY DEPENDENCY
 *   account_members.is_super_admin  a hard, audited bypass, deliberately NOT a
 *     role (spec §1). 22,408 of 33,363 local membership rows carry it, so
 *     turning it into an assignment would start evaluating folds that have been
 *     dead for two thirds of principals.
 *   accounts.mfa_required           an account setting, not a permission.
 *   account_group_members           (canonical name: kortix.group_members) —
 *     group MEMBERSHIP, which is an identity fact, not a grant.
 *   service_accounts                the principal must exist and be active.
 * It reads NONE of project_members, project_group_grants, iam_policies,
 * iam_resource_grants or account_members.account_role.
 */
import { timeStage } from '../lib/server-timing';
import { requestMemo } from '../lib/request-context';
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { accountGroupMembers, accountMembers, iamRoleActions, iamRoles, roleAssignments, serviceAccounts, type AgentGrant } from '@kortix/db';
import { ssoProviderIdOf } from '../shared/auth-identity';
import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { retryTransientDatabaseRead } from '../shared/database-errors';
import { isImpersonatingAccount, isImpersonationBlockedAccount } from '../shared/impersonation';
import { isUuid } from '../shared/validate';
import { isMyKortixAgentName } from '@kortix/shared';
import { isHumanOnlyAction, toLegacyAction } from '@kortix/shared/workspace-actions';
import { ttlMemo } from '../shared/ttl-memo';
import { keyScopeAllows } from './key-scope';
import { AGENT_DEFAULT_CEILING, agentPrincipalDecision } from './agent-principal';
import { agentMemberFallback, isAgentDefaultRoleKey } from './agent-default-role';
import { agentListAllows } from './agent-scope';
import {
  loadPermissionCatalog,
  loadSystemRoles,
  scopeForUncatalogedAction,
  unscopedDefaultFor,
  type ObjectType,
  type ScopeType,
} from './catalog';
import { registerPrincipalScopedMemo, registerProjectScopedMemo } from './cache-invalidation';
import { activeProjectIdsOf, clearWorkspaceFacts, tokenWorkspaceSharesAccount, workspaceFactsOf } from './workspace-facts';
import { buildDenialError } from './denial-message';
import { grantScopeOf, objectGrantScoped, storedAction } from './workspace-scope';
import { WORKSPACE_ROLES, workspaceRoleRank, type WorkspaceRole } from './roles';
import {
  actingPrincipal,
  actingTokenBinding,
  actorForUser,
  isAgentSessionToken,
  type Actor,
  type PrincipalRef,
  type TokenBinding,
} from './actor';
import { accountsView, accountKeyOfWorkspace } from '../workspaces/rows';

// ─── Public surface ─────────────────────────────────────────────────────────

/**
 * The object a verdict is about.
 *
 * `workspace` is the one scope (Workspaces, design.md §5): its id is the
 * workspace id (= `project_id`). `account` and `project` are the legacy shapes
 * and stay accepted permanently; `normalizeObj` folds all three into one
 * evaluation, so an old call site and a new one get the same verdict.
 *
 * Assignment reach is unchanged storage, read through one rule. An assignment
 * reaches workspace W when it is
 *   - `scope_type='project' AND scope_id=W`, or
 *   - `scope_type='account' AND account_id=W.account`.
 * For a 1:1 workspace that is today's semantics exactly. For a `split_pending`
 * legacy account (2+ active projects) an account-scope grant reaches every
 * project of the account, which is the permanently supported legacy state:
 * actions on the shared account rows (billing, members, SSO) need an
 * account-scope grant, i.e. a grant on every project of the account.
 */
export type Obj =
  | { type: 'account' }
  | { type: 'project'; id: string; resource?: { type: ObjectType; id: string } }
  | { type: 'workspace'; id: string; resource?: { type: ObjectType; id: string } };

/** The evaluation shape of an `Obj`: workspace and project are one thing. */
type EvalObj =
  | { type: 'account' }
  | { type: 'project'; id: string; resource?: { type: ObjectType; id: string } };

/** Fold the workspace shape onto the project shape the engine evaluates. */
export function normalizeObj(obj: Obj): EvalObj {
  if (obj.type === 'workspace') {
    return obj.resource ? { type: 'project', id: obj.id, resource: obj.resource } : { type: 'project', id: obj.id };
  }
  return obj;
}

/**
 * Why. Denial reasons are byte-identical to the strings `denial-message.ts` is
 * keyed on, because the 403 wording depends on them. The three ALLOW reasons
 * collapse to one (`role`) per spec §2.2: `account_role`, `project_role` and
 * `custom_policy` all mean "a role the principal holds grants this action", and
 * nothing renders them — the distinction only ever leaked the storage shape.
 */
export type Reason =
  | 'impersonation'
  | 'impersonation_scope'
  | 'token_out_of_scope'
  /** A workspace-bound token asked for an account-scope action of its OWN
   *  workspace's account, and that legacy account still holds other
   *  workspaces (split_pending). The account rows (members, roles, groups,
   *  keys, the audit log, the wallet) are shared with those workspaces, so no
   *  workspace key reaches them; a person's own key does. */
  | 'token_account_shared'
  | 'not_a_member'
  | 'super_admin'
  | 'account_mfa_required'
  /** The account requires single sign-on for this person's email domain, and
   *  the credential is not an identity of the account's own IdP. */
  | 'sso_required'
  | 'role'
  | 'account_role_insufficient'
  | 'project_target_required'
  | 'no_project_membership'
  | 'project_role_insufficient'
  | 'service_account_scope_insufficient'
  | 'resource_scope_insufficient'
  | 'agent_scope_insufficient'
  /** Agent-principal model: the action is in the agent's kortix_permissions
   *  but outside the role(s) an admin bound to the agent's service account. */
  | 'agent_ceiling_insufficient'
  /** A HUMAN_ONLY action (minting credentials, moving money; C8). No agent
   *  session, inherited or governed, ever passes it. */
  | 'agent_human_only_action'
  /** A workspace key's scope (`read` or a custom list) does not hold the
   *  action. The creator's role may; a key with that scope never does. */
  | 'key_scope_insufficient'
  /** The workspace is closing (a deletion request is open). Only its owners
   *  keep reading it and restoring it (design.md §3.2 C3). */
  | 'workspace_closed'
  /** AD88: a guest stands in the agent session's request chain
   *  ({@link guestInChain}), and the action is outside the guest allow-list
   *  ({@link GUEST_CHAIN_ALLOWED}). No grant, role or level lifts it. */
  | 'guest_boundary';

export interface Verdict {
  allowed: boolean;
  reason: Reason;
}

/**
 * Which objects of a type the actor may act on.
 *
 * `none` carries the REASON, because a list path owes its caller exactly what
 * the single-resource path owes them. `account_mfa_required` is the denial a
 * person can act on, and a listing that drops it renders as an empty account
 * with no way to discover the remedy — see `list-denial-parity.test.ts`.
 */
export type Accessible =
  | { mode: 'all' }
  | { mode: 'none'; reason?: Reason }
  | { mode: 'allow_only'; allowed: Set<string> };

/**
 * The account-wide MFA gate, written once and consulted by both `authorize`
 * and `listAccessibleProjects`. Browser sessions only: a token's scope was
 * already verified, and a PAT has no second factor to step up with.
 */
export function mfaGateBlocks(
  rec: { accountMfaRequired: boolean },
  tokenId: string | null | undefined,
  mfaAal: string | undefined,
): boolean {
  return rec.accountMfaRequired && !tokenId && mfaAal !== 'aal2';
}

const allow = (reason: Reason): Verdict => ({ allowed: true, reason });
const deny = (reason: Reason): Verdict => ({ allowed: false, reason });

/**
 * Authorize `actor` to perform `action` on `obj`.
 *
 * Precedence is fixed and total — every branch below returns, so there is no
 * order in which two rules can both apply:
 *
 *   1  impersonation act-as, then impersonation confinement
 *   1b HUMAN_ONLY for every agent session
 *   1c the workspace key's scope (read, custom), inside the creator's role
 *   2  the acting token's binding
 *   3  the acting principal (activated agent SA, else the launcher)
 *   3b the closing workspace (owners keep read, billing read, restore)
 *   4  token workspace scope
 *   5  super-admin bypass
 *   6  account-MFA gate (browser sessions only)
 *   7  scope containment + role expansion
 *   8  the verdict, and which constraint denied it
 *   9  object grants
 *  10  the agent-session grant intersection
 */
export function authorize(actor: Actor, action: string, obj: Obj = { type: 'account' }): Promise<Verdict> {
  // `Server-Timing: iam` — every capability decision on the request path.
  // Both action names are accepted forever: a workspace name is evaluated as
  // the legacy name it aliases (`@kortix/shared/workspace-actions`), because the
  // catalog and every role row store the legacy name.
  return timeStage('iam', () => authorizeObj(actor, toLegacyAction(action), obj));
}

async function authorizeObj(actor: Actor, action: string, obj: Obj): Promise<Verdict> {
  if (obj.type === 'workspace' && !isImpersonatingAccount(actor.userId, actor.accountId)) {
    // The reach rule's account half: the actor was resolved for one account, and
    // a workspace of another account is never reached by its assignments. Every
    // legacy `project` call site already resolves the actor for the project's own
    // account (`loadProjectForUser` → `actorOf(c, row.accountId)`); a workspace
    // call site gets that guarantee checked instead of assumed.
    const owner = await workspaceAccountOf(obj.id);
    if (owner === null || owner !== actor.accountId) return deny('no_project_membership');
  }
  return authorizeDecision(actor, action, normalizeObj(obj));
}

/**
 * The SSO-only gate alone (step 4a below), for account routes that decide on
 * membership without `authorize` (`GET /v1/accounts/:id`, members, invites,
 * branding, secret resources). `middleware/sso-gate.ts` applies it to every
 * `/v1/accounts/:accountId` request.
 */
export async function ssoRequiredFor(actor: Actor): Promise<boolean> {
  if (isImpersonatingAccount(actor.userId, actor.accountId)) return false;
  const rec = await resolvePrincipal(actingPrincipal(actor), actor.accountId);
  return rec?.accountSsoRequired === true;
}

async function authorizeDecision(actor: Actor, action: string, obj: EvalObj): Promise<Verdict> {
  // 1. ACT-AS. Above everything, and above the principal memo in particular:
  // `resolvePrincipal` is a TTL memo shared across requests, so widening the
  // actor inside it would cache "owner" and serve it to this operator's own
  // NON-impersonated requests for the rest of the window. Short-circuiting here
  // touches no cache at all. The grant was already validated this request by
  // middleware/impersonation.ts.
  if (isImpersonatingAccount(actor.userId, actor.accountId)) return allow('impersonation');
  // Confinement, not just widening: while a grant is live the operator is
  // denied every OTHER account, their own included.
  if (isImpersonationBlockedAccount(actor.userId, actor.accountId)) return deny('impersonation_scope');

  // 1b. HUMAN_ONLY (C8): minting credentials and moving money stay with
  // people. Every agent session, inherited (it acts as its launcher) or
  // governed (it acts as its service account), and above the super-admin
  // bypass: the launcher's bypass is exactly the power that must not pass to
  // the agent. This is the ONE agent wall; everything else is a grant.
  // A session token that names no service account (My Kortix) reads as a PAT;
  // its binding says it is a session, so the binding is read first.
  // 2. The acting token's binding: project confinement, agent grant, standing
  // identity — one memoized read, skipped entirely for browser requests.
  const { tokenId, binding } = await actingTokenBinding(actor);
  // An agent reaches one only through a person: the run of a held call they
  // approved carries `approvedExecutionId` (middleware/auth-in-process.ts).
  if (isHumanOnlyAction(action) && isAgentSessionToken(actor, binding) && !actor.ctx.approvedExecutionId) {
    return deny('agent_human_only_action');
  }

  // 1c. KEY SCOPE (design.md §3.2 C4a): a workspace key does what its scope
  // allows, and the rest of this function still decides the creator's CURRENT
  // role, so a key never exceeds it. Above the super-admin bypass: a read key
  // the workspace creator minted stays read-only.
  if (binding?.scopes && !keyScopeAllows(binding.scopes, action)) return deny('key_scope_insufficient');

  const catalog = await loadPermissionCatalog();
  const entry = catalog.byAction.get(action);
  const scope: ScopeType = entry?.scopeType ?? scopeForUncatalogedAction(action);

  // 3. The acting principal.
  const principal = actingPrincipal(actor);
  const [rec, facts] = await Promise.all([
    resolvePrincipal(principal, actor.accountId),
    workspaceFactsOf(actor.accountId),
  ]);
  if (!rec) return deny('not_a_member');

  // 3b. A CLOSING workspace (its deletion request is open): everyone loses it
  // at once except its owners, who keep reading it, reading its billing and
  // restoring it until the grace ends. Above the super-admin bypass: the bypass
  // must not keep a deleted workspace usable.
  if (facts.closing && !(rec.accountRoleKey === 'owner' && CLOSING_OWNER_ACTIONS.has(action))) {
    return deny('workspace_closed');
  }

  // 4. A token bound to one workspace is refused on every other workspace. An
  // account-scope action is in scope when it names the token's own workspace:
  // the account is the workspace's, and the workspace is not split_pending.
  if (!tokenScopeAllows(binding, tokenId, rec.kind, scope, obj, facts.soleProjectId)) {
    // Name the constraint the caller can act on. Read only on this denial path.
    const shared =
      scope === 'account' &&
      facts.splitPending &&
      !!binding?.projectId &&
      (await tokenWorkspaceSharesAccount(binding.projectId, actor.accountId));
    return deny(shared ? 'token_account_shared' : 'token_out_of_scope');
  }

  // 4a. SSO only. Above the super-admin bypass: the account creator holds
  // `is_super_admin`, and enforcement exists to close exactly that person's
  // password door. Every credential of a non-SSO identity in the enforced
  // domain is refused, a PAT included; an identity of the account's own IdP
  // passes. Break-glass for a broken IdP: a platform admin marks the domain
  // unverified (`PUT /v1/admin/api/accounts/:id/sso-domain-verification`),
  // which lifts enforcement.
  if (rec.accountSsoRequired) return deny('sso_required');

  // AD88 (Strix reviews 9 to 13): while a guest stands in a session token's request chain, the session acts under
  // the guest allow-list, whatever its agent's grant, ceiling or bound roles: it reads what is shared, chats, and uses
  // shared agents and Apps. Every session credential: governed (step 5a), an activated ungoverned one that steps 7/8
  // decide as its service account, and one with no service account (a `pat` bound to a session, which steps 7/8
  // decide as its user). The chain is read for every such request, an allowed action too: the read marks a session
  // a guest reaches (`guestChainOf`), so the mark stays after the guest's reach ends.
  // An allowed action of a session whose agent stands in for no guest of the chain (`guestVerdictOf` alone: the
  // agent is not shared with the guest) reads only what the guest reads: the guest's own verdict too. A chain a
  // guest reached that holds no guest now keeps the list alone: nobody it could leak to reaches the session.
  if (binding && isAgentSessionToken(actor, binding)) {
    const projectId = (obj.type === 'project' ? obj.id : null) ?? binding.projectId;
    const chain = projectId ? await guestChainOf(actorChain(actor, binding.sessionId ?? null, projectId, binding)) : null;
    if (projectId && chain?.marked) {
      if (!GUEST_CHAIN_ALLOWED.has(toLegacyAction(action))) return deny('guest_boundary');
      const verdict = await guestVerdictOf(chain, actor.accountId, projectId, { name: binding.agentGrant?.agent ?? chain.agentName ?? null });
      if (verdict.alone && verdict.guest && !(await authorizeDecision(actorForUser(verdict.guest, actor.accountId), action, obj)).allowed) {
        return deny('guest_boundary');
      }
    }
  }
  // Above the super-admin bypass, as HUMAN_ONLY: the creator's bypass must not pass to a session a guest steers.

  // 5. Super-admin. Above the MFA gate on purpose: flipping account MFA must
  // never be able to lock an account out permanently.
  if (rec.isSuperAdmin) return allow('super_admin');

  // 5a. AGENT PRINCIPAL (every governed grant, and every token that names its
  // own agent: a run nobody drives). The
  // session IS the agent: grant ∩ ceiling − HUMAN_ONLY. The launcher's role and
  // super-admin bit never reach this point — the principal is the agent's
  // service account (actingPrincipal), so step 5 above cannot fire for it.
  if (actor.credential.kind === 'agent_session' && actor.credential.agentPrincipal && binding) {
    // Null: an ungoverned agent no person drives. Its list allows all; its ceiling decides.
    const grant = binding.agentGrant;
    const target = obj.type === 'project' ? obj.id : null;
    // Bound roles are the ceiling as soon as ANY live role is bound (activated),
    // including a zero-action custom role that pins the agent to deny. With
    // none bound, the built-in default ceiling applies.
    const bound = actor.credential.activated;
    const roles = bound && (target || scope === 'account') ? await loadSystemRoles() : null;
    const systemRole = roles && target ? effectiveProjectRole(roles, rec, target, facts.soleProjectId) : null;
    // An ungoverned agent (no grant) and My Kortix, a person's own assistant,
    // never exceed the person who launched the session: the default ceiling
    // holds every grantable action, a member's role does not. A run Kortix
    // launched (a trigger, a channel) names no person.
    const launcher = !grant || isMyKortixAgentName(grant.agent) ? await sessionLauncherOf(binding.sessionId) : null;
    const launcherAllows = launcher ? (await authorize(actorForUser(launcher, actor.accountId), action, obj)).allowed : true;
    const verdict = agentPrincipalDecision({
      action,
      scope,
      targetProjectId: target,
      tokenProjectId: binding.projectId,
      accountInScope: binding.projectId !== null && binding.projectId === facts.soleProjectId,
      grant,
      humanApproved: Boolean(actor.ctx.approvedExecutionId),
      ceilingAllows: (a) =>
        bound
          ? scope === 'account'
            ? rec.accountRoleActions.has(a) || customRoleAllows(rec, scope, a, obj)
            : (systemRole !== null && systemRole.actions.has(a)) || customRoleAllows(rec, scope, a, obj)
          : AGENT_DEFAULT_CEILING.has(a) && launcherAllows,
    });
    return verdict.allowed ? allow('role') : deny(verdict.reason);
  }

  // 6. Account-wide MFA. Browser sessions only — a token's scope was just
  // verified in step 4, and a PAT has no second factor to step up with.
  if (mfaGateBlocks(rec, tokenId, actor.ctx.mfaAal)) {
    return deny('account_mfa_required');
  }

  // 7/8. Account scope. AD88 (Strix review 3): a custom role never lifts an
  // account guest; the guest role alone decides for them.
  if (scope === 'account') {
    if (rec.kind === 'member' && rec.accountRoleActions.has(action)) return allow('role');
    if (!(rec.kind === 'member' && rec.accountRoleKey === 'guest') && customRoleAllows(rec, scope, action, obj)) return allow('role');
    return deny('account_role_insufficient');
  }

  if (obj.type !== 'project') return deny('project_target_required');

  // A custom role can grant project access with NO system project role at all
  // (the department case), so the system role is one source in the union, not a
  // gate. A service account has no membership, so no IMPLICIT project role, but
  // a system project role (`manager`/`member`) an admin binds to it counts
  // exactly like a custom one. Before 2026-09-22 only members read system
  // roles here: binding `member` to an agent's service account activated it and
  // granted nothing, bricking the agent (spec §1.5).
  const roles = await loadSystemRoles();
  const systemRole = effectiveProjectRole(roles, rec, obj.id, facts.soleProjectId);
  const granted =
    (systemRole !== null && systemRole.actions.has(action)) || guestCustomRoleAllows(roles, rec, systemRole, action, obj);

  if (!granted) {
    if (rec.kind === 'service_account') return deny('service_account_scope_insufficient');
    if (systemRole === null) return deny('no_project_membership');
    return deny('project_role_insufficient');
  }

  // 9. OBJECT GRANTS. Only for a human member below the implicit-manager tier:
  // account owners/admins and service accounts bypass, exactly as today.
  //
  // A project `manager` does NOT bypass — an explicit grant restricts them as
  // much as it restricts a member, which is what makes "scope this agent to the
  // finance group" mean anything. What the manager tier buys is the UNSCOPED
  // default, and that default is now a property of the OBJECT TYPE
  // (object_policies) rather than an argument threaded through the caller.
  if (obj.resource && rec.kind === 'member' && !isImplicitManager(rec.accountRoleKey)) {
    const managerTier = systemRole !== null && systemRole.actions.has('project.write');
    const grants = await loadObjectGrants(obj.id, obj.resource.type);
    const usable = await objectUsable(
      obj.resource.type,
      grants.get(obj.resource.id),
      principal.id,
      rec.groupIds,
      managerTier,
      obj.resource.id,
      guestTier(systemRole, rec.accountRoleKey),
    );
    if (!usable) return deny('resource_scope_insufficient');
  }

  // 10. role ∩ the agent's list, for a token that carries a grant but did not
  // take step 5a (a session token with no service account). Kept as the
  // backstop so a list is never ignored; a no-op for a null grant and `all`.
  if (tokenId && !agentListAllows(binding?.agentGrant ?? null, action)) {
    return deny('agent_scope_insufficient');
  }

  return allow('role');
}

/**
 * effective(agent, action) for a surface that does not go through a route gate
 * — the App gate (apps/access.ts), the connector gateway. Spec 2026-09-22 §2.1:
 * `action ∈ kortix_permissions ∧ action ∈ ceiling ∧ action ∉ HUMAN_ONLY`, asked
 * of the session's own project (or `projectId`).
 *
 * Returns false for any actor that is NOT an agent session under the
 * agent-principal model (ungoverned grant, human, PAT): those callers
 * keep their existing decision path. Check `isAgentPrincipalActor(actor)`
 * (iam/actor.ts) first to choose the path.
 */
export async function agentEffectiveAllows(actor: Actor, action: string, projectId?: string): Promise<boolean> {
  return (await agentEffectiveVerdict(actor, action, projectId)).allowed;
}

/** `agentEffectiveAllows` with the verdict reason, for a coded denial. */
export async function agentEffectiveVerdict(actor: Actor, action: string, projectId?: string): Promise<Verdict> {
  const c = actor.credential;
  if (c.kind !== 'agent_session' || !c.agentPrincipal) return deny('agent_scope_insufficient');
  const target = projectId ?? c.projectId;
  if (!target) return deny('project_target_required');
  return authorize(actor, action, { type: 'project', id: target });
}

/**
 * Step 5a of `authorize` for an agent with no token: what agent `grant` may
 * do on project `projectId` as its service account `serviceAccountId`, its
 * `kortix_permissions` ∩ its ceiling (the roles bound to the service account,
 * else the default ceiling) − HUMAN_ONLY. The steps before 5a that read the
 * token (act-as, key scope, token scope) do not apply; a service account
 * that does not resolve (missing, disabled) may nothing, as step 3 asks.
 * `null`: the agent has no service account yet, so no role is bound to it
 * and the default ceiling applies. The Drive-style seed (A2.3) freezes an
 * agent's live config rule with it.
 */
export async function agentPrincipalMay(input: {
  accountId: string;
  projectId: string;
  serviceAccountId: string | null;
  grant: AgentGrant;
}): Promise<(action: string) => boolean> {
  const { accountId, projectId, serviceAccountId, grant } = input;
  const decide = (raw: string, ceilingAllows: (action: string) => boolean) =>
    agentPrincipalDecision({ action: toLegacyAction(raw), scope: 'project', targetProjectId: projectId, tokenProjectId: projectId, grant, ceilingAllows }).allowed;
  if (serviceAccountId === null) return (raw) => decide(raw, (a) => AGENT_DEFAULT_CEILING.has(a));
  // Loaded here: suites that stub ./actor name only the exports they use.
  const { loadServiceAccountActivation } = await import('./actor');
  const [rec, facts, activated] = await Promise.all([
    resolvePrincipal({ type: 'service_account', id: serviceAccountId }, accountId),
    workspaceFactsOf(accountId),
    loadServiceAccountActivation(serviceAccountId, accountId),
  ]);
  if (!rec) return () => false;
  const systemRole = activated ? effectiveProjectRole(await loadSystemRoles(), rec, projectId, facts.soleProjectId) : null;
  const obj: Obj = { type: 'project', id: projectId };
  return (raw) =>
    decide(raw, (a) => (activated ? (systemRole !== null && systemRole.actions.has(a)) || customRoleAllows(rec, 'project', a, obj) : AGENT_DEFAULT_CEILING.has(a)));
}

/** `authorize`, but a denial throws the 403 the route layer surfaces. */
export async function assertAuthorized(actor: Actor, action: string, obj: Obj = { type: 'account' }): Promise<void> {
  const verdict = await authorize(actor, action, obj);
  if (!verdict.allowed) throw buildDenialError(action, verdict.reason, undefined, { resource: 'resource' in obj ? obj.resource : undefined });
}

/**
 * Batch sibling: which resources of `resourceType` may the actor perform
 * `action` on. Kept because a per-item loop would be an N+1 on the hottest
 * pages — `GET /v1/projects` and the agent/skill lists.
 *
 * Returns the accessible PROJECT ids. Every other resource type is reached
 * through its project and answered by `filterAccessibleObjects`, which takes
 * the ids the manifest declares — see the note in the body.
 */
export async function listAccessible(
  actor: Actor,
  rawAction: string,
  resourceType: 'project' | 'workspace' | ObjectType,
): Promise<Accessible> {
  const action = toLegacyAction(rawAction);
  // A workspace IS a project row: listing workspaces lists projects.
  if (resourceType === 'workspace') return listAccessibleProjects(actor, action);
  // Only projects are listable standalone. An object (an agent, a skill) is
  // always reached THROUGH its project, and the caller already holds the ids
  // the manifest declares — `filterAccessibleObjects` is that surface, and it
  // can answer the unscoped-default question the id-less `Accessible` shape
  // cannot express.
  if (resourceType !== 'project') return { mode: 'none' };
  return listAccessibleProjects(actor, action);
}

function listAccessibleProjects(actor: Actor, action: string): Promise<Accessible> {
  return timeStage('iam', () => listAccessibleProjectsUntimed(actor, action));
}

async function listAccessibleProjectsUntimed(actor: Actor, action: string): Promise<Accessible> {
  // Same short-circuit as authorize, for the same cache reason. Without it the
  // operator sees an empty project list inside an account whose every project
  // they can already open by id — a confusing half-state, not a narrower one.
  if (isImpersonatingAccount(actor.userId, actor.accountId)) return { mode: 'all' };
  if (isImpersonationBlockedAccount(actor.userId, actor.accountId)) {
    return { mode: 'none', reason: 'impersonation' };
  }

  const { tokenId, binding } = await actingTokenBinding(actor);
  const principal = actingPrincipal(actor);
  const [rec, facts] = await Promise.all([
    resolvePrincipal(principal, actor.accountId),
    workspaceFactsOf(actor.accountId),
  ]);
  if (!rec) return { mode: 'none', reason: 'not_a_member' };

  // A closing workspace lists for its owners only (the canonical list serves
  // it to them as `deleting`); `authorize` below decides each action.
  if (facts.closing && rec.accountRoleKey !== 'owner') return { mode: 'none', reason: 'workspace_closed' };

  // A token bound to one project narrows the listing to that project, for a
  // human PAT and an agent session alike. A direct service-account bearer has
  // no account_tokens row, so its own assignments drive the listing below; a
  // null binding for anything else is a revoked token.
  if (tokenId) {
    if (!binding) {
      if (rec.kind !== 'service_account') return { mode: 'none', reason: 'token_out_of_scope' };
    } else if (binding.projectId) {
      const v = await authorize(actor, action, { type: 'project', id: binding.projectId });
      return v.allowed
        ? { mode: 'allow_only', allowed: new Set([binding.projectId]) }
        : { mode: 'none', reason: v.reason };
    }
  }

  // SSO only IS applied to the listing, unlike MFA below: the remedy is a new
  // sign-in through the IdP, not a step-up on this page, and a password
  // identity of the enforced domain must not enumerate the account's projects.
  if (rec.accountSsoRequired) return { mode: 'none', reason: 'sso_required' };

  if (rec.isSuperAdmin) return { mode: 'all' };

  // The account-wide MFA gate is DELIBERATELY not applied here. Enumerating a
  // project is not using it: every per-project action goes through
  // `authorize`, which still denies `account_mfa_required` and returns the
  // coded 403 that opens the step-up dialog. Gating the LIST instead turned
  // opening the project switcher into a modal auth challenge, and before that
  // (when the listing swallowed the reason) into an account that looked empty.
  // Show the projects; challenge on open. See `list-denial-parity.test.ts`.

  const roles = await loadSystemRoles();

  // Owner/admin hold implicit Manager on every project: allowed unless Manager
  // itself lacks the action.
  if (isImplicitManager(rec.accountRoleKey)) {
    const manager = roles.byKey.get('project:manager');
    return manager?.actions.has(action) ? { mode: 'all' } : { mode: 'none', reason: 'role' };
  }

  const allowed = new Set<string>();
  // Membership is access (C3): an account member reaches the account's one
  // workspace at the member tier while it is not split_pending.
  const implicitTier = implicitProjectTierKey(rec.accountRoleKey);
  if (implicitTier && facts.soleProjectId && roles.byKey.get(`project:${implicitTier}`)?.actions.has(action)) {
    allowed.add(facts.soleProjectId);
  }
  for (const [projectId, roleIds] of rec.projectSystemRoleIds) {
    for (const roleId of roleIds) {
      if (roles.byId.get(roleId)?.actions.has(action)) {
        allowed.add(projectId);
        break;
      }
    }
  }
  // Custom roles union in: an account-scoped one covers every project, a
  // project-scoped one adds just its project — so a department member sees the
  // company project with no system project role at all.
  // AD88 (Strix reviews 3, 4 and 5): on a project where the person is on the
  // guest tier (an account guest, or a project guest role), a custom role
  // lists only an action the guest role holds, and only through a grant that
  // names that project, as `authorize` decides it (`guestCustomRoleAllows`).
  const guestHolds = roles.byKey.get('project:guest')?.actions.has(action) ?? false;
  const onGuestTier = (projectId: string) =>
    rec.kind === 'member' && guestTier(effectiveProjectRole(roles, rec, projectId, facts.soleProjectId), rec.accountRoleKey);
  let everyProject = false;
  for (const ca of rec.customActions) {
    if (ca.action !== action) continue;
    if (ca.scopeType === 'account') everyProject = true;
    else if (ca.scopeType === 'project' && ca.scopeId && (guestHolds || !onGuestTier(ca.scopeId))) allowed.add(ca.scopeId);
  }
  if (!everyProject) return { mode: 'allow_only', allowed };
  // An account-wide grant covers every project but those on the guest tier.
  if (rec.kind !== 'member' || (rec.accountRoleKey !== 'guest' && ![...rec.projectSystemRoleIds.keys()].some(onGuestTier))) return { mode: 'all' };
  for (const projectId of await activeProjectIdsOf(actor.accountId)) if (!onGuestTier(projectId)) allowed.add(projectId);
  return { mode: 'allow_only', allowed };
}

/**
 * Of `objectIds`, the ones the actor may use. The list form of step 9 — used by
 * the agent/skill pickers, which must not render an object the caller cannot
 * launch. Preserves input order, one memo hit for the whole list.
 */
export async function filterAccessibleObjects(
  actor: Actor,
  projectId: string,
  objectType: ObjectType,
  objectIds: readonly string[],
): Promise<string[]> {
  if (objectIds.length === 0) return [];
  const rule = await objectRuleFor(actor, projectId, objectType);
  return objectIds.filter((id) => rule.usable(id));
}

/**
 * Of `objectIds`, the ones no person or group grant reserves in `projectId`:
 * an object no grant row names, and an object a `project` grant names. It is
 * the object rule ({@link grantRuleAllows}) for a principal no user or group
 * grant names, with every ungranted object open. The type's default and the
 * member tier do not apply: the caller acts for no person, such as a shared
 * chat whose sessions run as the account owner.
 */
export async function filterUnreservedObjects(
  projectId: string,
  objectType: ObjectType,
  objectIds: readonly string[],
): Promise<string[]> {
  if (objectIds.length === 0) return [];
  const grants = await loadObjectGrants(projectId, objectType);
  const noGroups: ReadonlySet<string> = new Set();
  return objectIds.filter((id) => grantRuleAllows(objectType, grants.get(id), '', noGroups, true, id));
}

/** The object rule of one actor for one object type in one project ({@link objectRuleFor}). */
export interface ObjectRule {
  /** May the actor use the object `objectId`? What {@link filterAccessibleObjects} answers for it. */
  usable(objectId: string): boolean;
  /** True when `usable` passes every object id, whatever the id. */
  everyUsable: boolean;
}

const EVERY_OBJECT: ObjectRule = { usable: () => true, everyUsable: true };
const NO_OBJECT: ObjectRule = { usable: () => false, everyUsable: false };

/**
 * The rule {@link filterAccessibleObjects} applies, for any object id of
 * `objectType` in `projectId`: the caller-level gate, the project role, the
 * object grants and the type's unscoped default, each read once. A caller
 * that maps objects to other things (files, by the agent and skill scope)
 * asks `usable` per object, and skips the objects when `everyUsable`.
 */
export async function objectRuleFor(actor: Actor, projectId: string, objectType: ObjectType): Promise<ObjectRule> {
  const own = await objectRuleOf(actor, projectId, objectType);
  // AD88 (Strix review 13): a session token a guest reaches reads only the objects each guest of its chain may use, and
  // never more than its own rule. A chain with no guest in it now: none. The guests' rules are of persons: no recursion.
  const token = await sessionTokenChain(actor, projectId);
  if (!token?.chain.marked) return own;
  if (token.chain.guests.length === 0) return NO_OBJECT;
  const rules = [own, ...(await Promise.all(token.chain.guests.map((guest) => objectRuleOf(actorForUser(guest, actor.accountId), projectId, objectType))))];
  return { usable: (id) => rules.every((rule) => rule.usable(id)), everyUsable: rules.every((rule) => rule.everyUsable) };
}

async function objectRuleOf(actor: Actor, projectId: string, objectType: ObjectType): Promise<ObjectRule> {
  const gate = await objectAccessGate(actor);
  if (gate.kind === 'all') return EVERY_OBJECT;
  if (gate.kind === 'none') return NO_OBJECT;
  const { principal, rec, facts } = gate;

  const roles = await loadSystemRoles();
  const systemRole = effectiveProjectRole(roles, rec, projectId, facts.soleProjectId);
  // Step 8 before step 9, as in `authorize`: the Slack and Teams pickers reach
  // here with only an account member, and a `project` grant names everyone IN
  // the project, not everyone in the account.
  const inProject =
    (systemRole !== null && systemRole.actions.has('project.read')) ||
    customRoleAllows(rec, 'project', 'project.read', { type: 'project', id: projectId });
  if (!inProject) return NO_OBJECT;
  const managerTier = systemRole !== null && systemRole.actions.has('project.write');
  const guest = guestTier(systemRole, rec.accountRoleKey);
  const [grants, unscoped] = await Promise.all([loadObjectGrants(projectId, objectType), unscopedDefaultFor(objectType)]);
  // AD88: a guest gets no type's open default; only a grant that names them opens an object.
  const ungrantedOpen = managerTier || (unscoped === 'open' && !guest);

  const groups = new Set(rec.groupIds);
  return {
    usable: (id) => grantRuleAllows(objectType, grants.get(id), principal.id, groups, ungrantedOpen, id, guest),
    // An object no grant row names passes, and so does every object a grant row names.
    everyUsable: ungrantedOpen && [...grants.values()].every((principals) => grantRuleAllows(objectType, principals, principal.id, groups, ungrantedOpen, undefined, guest)),
  };
}

type ObjectAccessGate =
  | { kind: 'all' }
  | { kind: 'none' }
  | { kind: 'scoped'; principal: PrincipalRef; rec: PrincipalRecord; facts: Awaited<ReturnType<typeof workspaceFactsOf>> };

/**
 * The caller-level steps of {@link filterAccessibleObjects}, before any object
 * grant: `all` passes every object, `none` passes none, `scoped` goes on to the
 * per-object grants.
 */
async function objectAccessGate(actor: Actor): Promise<ObjectAccessGate> {
  // Step 1, as in `authorize`: act-as runs every agent of the target account,
  // and nothing anywhere else. Checked before the principal memo.
  if (isImpersonatingAccount(actor.userId, actor.accountId)) return { kind: 'all' };
  if (isImpersonationBlockedAccount(actor.userId, actor.accountId)) return { kind: 'none' };
  const principal = actingPrincipal(actor);
  const [rec, facts] = await Promise.all([
    resolvePrincipal(principal, actor.accountId),
    workspaceFactsOf(actor.accountId),
  ]);
  if (!rec) return { kind: 'none' };
  if (facts.closing && rec.accountRoleKey !== 'owner') return { kind: 'none' };
  if (rec.isSuperAdmin) return { kind: 'all' };
  if (rec.kind !== 'member') return { kind: 'all' };
  if (isImplicitManager(rec.accountRoleKey)) return { kind: 'all' };
  return { kind: 'scoped', principal, rec, facts };
}

/**
 * Does ONE object grant name this principal?
 *
 *   user     -> that user
 *   group    -> any member of that group
 *   project  -> everyone with access to the project but its guests (AD88).
 *               The grant map is loaded per project, so a `project` row here
 *               is always the caller's own project, and the caller has
 *               already passed the project-role check. The DB shape check
 *               keeps `principal_id = scope_id` for every writer.
 *
 * Any other kind grants nothing.
 */
export function objectGrantReaches(
  grant: { principalType: string; principalId: string },
  principalId: string,
  groupIds: ReadonlySet<string>,
  /** The caller is a guest (AD88): a `project` row ("everyone in the workspace") does not name them. */
  guest = false,
): boolean {
  if (grant.principalType === 'project') return !guest;
  if (grant.principalType === 'user') return grant.principalId === principalId;
  if (grant.principalType === 'group') return groupIds.has(grant.principalId);
  return false;
}

// ─── Pure decision helpers (exported for unit tests) ────────────────────────

/**
 * Is the acting token in scope for this request? Computed from the binding
 * already loaded — no extra query.
 *
 *   no token                 -> true  (browser)
 *   null binding             -> true only for a direct service-account bearer,
 *                               which has no account_tokens row at all; a null
 *                               binding for anything else is a revoked token
 *   unscoped token           -> true, falls through to permissions
 *   account-scope action     -> true only when the token's workspace IS the
 *                               actor's account's one workspace (1:1, not
 *                               split_pending): the account half of the token's
 *                               own workspace (design.md §3.2 C4)
 *   any other project        -> false
 *
 * `accountWorkspaceId` is the actor's account's one live workspace, or null
 * when it has none or is split_pending.
 */
export function tokenScopeAllows(
  binding: { projectId: string | null } | null,
  tokenId: string | undefined,
  principalKind: 'member' | 'service_account',
  scope: ScopeType,
  rawObj: Obj,
  accountWorkspaceId: string | null = null,
): boolean {
  if (!tokenId) return true;
  if (!binding) return principalKind === 'service_account';
  if (!binding.projectId) return true;
  if (scope === 'account') return accountWorkspaceId !== null && binding.projectId === accountWorkspaceId;
  const obj = normalizeObj(rawObj);
  if (obj.type !== 'project') return false;
  return obj.id === binding.projectId;
}

/** Owner and admin hold implicit Manager on every project in their account. */
export function isImplicitManager(accountRoleKey: string | null): boolean {
  return accountRoleKey === 'owner' || accountRoleKey === 'admin';
}

/**
 * The one object an unscoped `closed` type still opens to every project member:
 * My Kortix, the built-in agent. It acts with exactly the person's role and
 * reach (every connector and secret they can use), so an agent grant would add nothing; a
 * hand-off it makes is a new session, authorized against that agent's grants.
 * Grant rows on it still decide, as on any object.
 */
export function openToEveryMember(objectType: string, objectId: string): boolean {
  return objectType === 'agent' && isMyKortixAgentName(objectId);
}

/**
 * Is this object usable? THE object rule, and the only place that decides what
 * "nobody scoped this" means.
 *
 *   no grant rows at all -> the OBJECT TYPE's default (agents closed, the rest
 *                           open), with the manager tier always getting open
 *   >=1 grant row        -> only the named principals, identically for both
 *                           tiers (`objectGrantReaches`; a `project` row names
 *                           everyone in the project)
 */
export async function objectUsable(
  objectType: string,
  grantsForObject: Array<{ principalType: string; principalId: string }> | undefined,
  principalId: string,
  groupIds: readonly string[],
  managerTier: boolean,
  /** The object's id, for the objects open to every member ({@link openToEveryMember}). */
  objectId?: string,
  /** The caller is a guest (AD88, {@link guestTier}): no open default, no `project` row, no My Kortix. */
  guest = false,
): Promise<boolean> {
  // The type's default is read only when no grant row and no tier decides.
  const ungranted = !grantsForObject || grantsForObject.length === 0;
  const ungrantedOpen = managerTier || (!guest && ungranted && (await unscopedDefaultFor(objectType)) === 'open');
  return grantRuleAllows(objectType, grantsForObject, principalId, new Set(groupIds), ungrantedOpen, objectId, guest);
}

/**
 * {@link objectUsable} once its inputs are read: `ungrantedOpen` is the manager
 * tier or the type's `open` default. Every form of the object rule
 * (`objectUsable`, {@link objectRuleFor}) decides here.
 */
function grantRuleAllows(
  objectType: string,
  grantsForObject: ReadonlyArray<{ principalType: string; principalId: string }> | undefined,
  principalId: string,
  groups: ReadonlySet<string>,
  ungrantedOpen: boolean,
  objectId?: string,
  guest = false,
): boolean {
  if (!grantsForObject || grantsForObject.length === 0) {
    // AD88: My Kortix is no agent shared with a guest; a guest starts sessions only with agents shared with them.
    return ungrantedOpen || (!guest && objectId !== undefined && openToEveryMember(objectType, objectId));
  }
  return grantsForObject.some((g) => objectGrantReaches(g, principalId, groups, guest));
}

// ─── Principal resolution ───────────────────────────────────────────────────

const TTL_MS = (() => {
  const raw = Number(process.env.IAM_CACHE_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 15_000;
})();

/** An action a CUSTOM role grants the principal, and where it applies. */
export interface CustomAction {
  scopeType: string;
  scopeId: string | null;
  action: string;
}

interface PrincipalRecord {
  /** 'member' = an account member (has a system role at account scope).
   *  'service_account' = a machine identity with no membership baseline. */
  kind: 'member' | 'service_account';
  isSuperAdmin: boolean;
  accountMfaRequired: boolean;
  /** The account enforces SSO on a verified domain, this principal's email is
   *  in that domain, and the principal is not an identity of that IdP. */
  accountSsoRequired: boolean;
  /** 'owner' | 'admin' | 'member', from the system role held at account scope. */
  accountRoleKey: string | null;
  accountRoleActions: ReadonlySet<string>;
  groupIds: string[];
  /** projectId -> the SYSTEM project roles held there (direct or via a group). */
  projectSystemRoleIds: ReadonlyMap<string, string[]>;
  /** Actions from NON-system (account-authored) roles. */
  customActions: CustomAction[];
  /**
   * The NON-system roles held, once each per (role, scope): what a config
   * general access row (`principal_type = 'role'`, Drive-style Access Plan
   * AD40) is matched against ({@link configAudienceOf}). Read by the
   * custom-actions query: a custom role with no action is not held here.
   */
  customRoles: CustomRoleHeld[];
}

/** A custom role the principal holds, and where its assignment applies. */
export interface CustomRoleHeld {
  roleId: string;
  scopeType: string;
  scopeId: string | null;
}

/**
 * Everything about the principal that does not depend on the object.
 *
 * FOUR queries, all in ONE `Promise.all` — depth, not count, is what costs time
 * on a page that fires 10+ authorized requests in parallel. That is the same
 * depth `resolveActorV2` had, and it must not grow: `loadProjectForUser` alone
 * runs at 194 call sites.
 *
 * Positive-only caching, deliberately: a freshly granted member sees access on
 * their very next request, while a revoked one keeps it for at most one TTL
 * window. That asymmetry is the existing security posture, and every write path
 * calls `invalidateIamCacheForUser` to close the revoke side on the writing
 * replica.
 */
async function resolvePrincipalUncached(
  principal: PrincipalRef,
  accountId: string,
): Promise<PrincipalRecord | null> {
  if (!accountId) return null;
  // A malformed account id (a slug, a stray literal segment) never matches a
  // membership, and letting it reach the uuid-typed casts below ends the
  // request as SQLSTATE 22P02 → an opaque 500 (Better Stack pattern 97669531,
  // KRTX-211). Answer the same "no membership" the engine answers for a real
  // non-member id — every account-scoped route the engine authorizes gets its
  // own denial shape, never a 500.
  if (!isUuid(accountId)) return null;
  const pid = principal.id;

  // Group membership drives two of the four queries, so it is inlined as a
  // subquery rather than awaited first — otherwise the whole resolve becomes
  // two round trips instead of one.
  const memberGroups = db
    .select({ gid: accountGroupMembers.groupId })
    .from(accountGroupMembers)
    .where(eq(accountGroupMembers.userId, pid));

  const principalMatches = or(
    and(eq(roleAssignments.principalType, 'user'), eq(roleAssignments.principalId, pid)),
    and(eq(roleAssignments.principalType, 'group'), inArray(roleAssignments.principalId, memberGroups)),
    and(eq(roleAssignments.principalType, 'service_account'), eq(roleAssignments.principalId, pid)),
  );
  const live = or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`));

  const [identityRows, groupRows, assignmentRows, customRows] = await Promise.all([
    // is_super_admin and mfa_required are NOT permissions — see the module note.
    db
      .select({
        isSuperAdmin: accountMembers.isSuperAdmin,
        mfaRequired: accountsView.mfaRequired,
        // SSO only: the account's IdP enforces sign-in for a domain it proved
        // control of, this person's email is in that domain, and this auth user
        // is not an identity of that IdP (a password, email-code or social
        // identity, or another IdP's). A subquery of the same read, so the
        // resolve stays one round trip deep.
        ssoRequired: sql<boolean>`EXISTS (
          SELECT 1
            FROM kortix.account_sso_providers enforcing
            JOIN auth.users person ON person.id = ${pid}::uuid
           WHERE enforcing.account_id = ${qualifiedColumn(accountsView.accountId)}
             AND enforcing.enforce_sso
             AND enforcing.domain_verified_at IS NOT NULL
             AND enforcing.primary_domain = split_part(lower(trim(person.email)), '@', 2)
             AND ${ssoProviderIdOf(sql`person`)} IS DISTINCT FROM enforcing.supabase_sso_provider_id::text
        )`,
      })
      .from(accountMembers)
      .innerJoin(accountsView, eq(accountsView.accountId, accountMembers.accountId))
      .where(and(eq(accountMembers.userId, pid), eq(accountMembers.accountId, accountId)))
      .limit(1),
    db
      .select({ groupId: accountGroupMembers.groupId })
      .from(accountGroupMembers)
      .where(eq(accountGroupMembers.userId, pid)),
    // Assignments of SYSTEM roles, plus every object assignment. No action join:
    // the six system roles are memoized whole, so expanding them costs nothing.
    retryTransientDatabaseRead(async () =>
      db
        .select({
          roleId: roleAssignments.roleId,
          scopeType: roleAssignments.scopeType,
          scopeId: roleAssignments.scopeId,
          objectType: roleAssignments.objectType,
          principalType: roleAssignments.principalType,
          roleKey: iamRoles.key,
          roleScopeType: iamRoles.scopeType,
        })
        .from(roleAssignments)
        .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
        .where(and(eq(roleAssignments.accountId, accountId), live, isNull(iamRoles.accountId), principalMatches)),
    ),
    // Actions granted by CUSTOM roles. Joined here for the same reason the
    // legacy policy query joined: it keeps the resolve one round trip deep, and
    // it returns [] for the overwhelmingly common account with no custom roles.
    retryTransientDatabaseRead(async () =>
      db
        .select({
          roleId: roleAssignments.roleId,
          scopeType: roleAssignments.scopeType,
          scopeId: roleAssignments.scopeId,
          roleScopeType: iamRoles.scopeType,
          action: iamRoleActions.action,
        })
        .from(roleAssignments)
        .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
        .innerJoin(iamRoleActions, eq(iamRoleActions.roleId, roleAssignments.roleId))
        .where(
          and(
            eq(roleAssignments.accountId, accountId),
            live,
            isNotNull(iamRoles.accountId),
            isNull(roleAssignments.objectType),
            principalMatches,
          ),
        ),
    ),
  ]);

  const systemRoles = await loadSystemRoles();

  let accountRoleKey: string | null = null;
  let accountRoleActions: ReadonlySet<string> = EMPTY_SET;
  const projectSystemRoleIds = new Map<string, string[]>();

  // The account role first: an account guest reads a team's project role below.
  for (const row of assignmentRows) {
    // An object assignment carries the `agent-user` marker role and grants
    // nothing on its own — it must never be read as a project role, or a member
    // handed one agent would silently acquire the tier the role implies.
    if (row.objectType !== null) continue;
    // The workspace form (R2b) reads as its role's scope (`workspace-scope.ts`).
    if (row.roleScopeType !== 'account' || grantScopeOf(row) !== 'account') continue;
    // An account role makes a person a member. A service account never is one (IAM refuses it the role, 400): a row
    // written anyway grants nothing, so no session that runs as a service account reaches account administration.
    if (row.principalType === 'service_account') continue;
    const role = systemRoles.byId.get(row.roleId);
    if (role && accountRoleRank(role.key) > accountRoleRank(accountRoleKey)) {
      accountRoleKey = role.key;
      accountRoleActions = role.actions;
    }
  }
  // AD88 (Strix review 2): a team's project member or manager role never
  // lifts an account guest. It reads as the project guest tier: the workspace
  // stays theirs, under the guest rules. Only a role assigned to the person
  // (a members manager's decision about them) lifts a guest.
  const guestRoleId = accountRoleKey === 'guest' ? systemRoles.byKey.get('project:guest')?.roleId : undefined;
  for (const row of assignmentRows) {
    if (row.objectType !== null || row.roleScopeType !== 'project' || grantScopeOf(row) !== 'project' || !row.scopeId) continue;
    // AD86: `agent-default` names the default ceiling of an agent with no role; it is no project role.
    if (row.roleKey === 'agent-user' || isAgentDefaultRoleKey(row.roleKey)) continue;
    const teamLift = guestRoleId && row.principalType === 'group' && (row.roleKey === 'member' || row.roleKey === 'manager');
    const roleId = teamLift ? guestRoleId : row.roleId;
    const list = projectSystemRoleIds.get(row.scopeId);
    if (list) list.push(roleId);
    else projectSystemRoleIds.set(row.scopeId, [roleId]);
  }

  // Normalized to the legacy scope and action name, so a workspace-form row
  // (R2b) compares like the legacy row it replaces.
  const customActions: CustomAction[] = customRows.map((r) => {
    const scopeType = grantScopeOf({ scopeType: r.scopeType, roleScopeType: r.roleScopeType }) ?? r.scopeType;
    return {
      scopeType,
      scopeId: scopeType === 'account' ? null : r.scopeId,
      action: storedAction(r.action),
    };
  });
  const customRoles = new Map<string, CustomRoleHeld>();
  for (const [i, r] of customRows.entries()) {
    const { scopeType, scopeId } = customActions[i]!;
    customRoles.set(`${r.roleId}|${scopeType}|${scopeId ?? ''}`, { roleId: r.roleId, scopeType, scopeId });
  }

  if (accountRoleKey !== null) {
    return {
      kind: 'member',
      isSuperAdmin: identityRows[0]?.isSuperAdmin ?? false,
      accountMfaRequired: identityRows[0]?.mfaRequired ?? false,
      accountSsoRequired: identityRows[0]?.ssoRequired === true,
      accountRoleKey,
      accountRoleActions,
      groupIds: groupRows.map((g) => g.groupId),
      projectSystemRoleIds,
      customActions,
      customRoles: [...customRoles.values()],
    };
  }

  // Not a member. Is this id a service account in this account? Rare path: only
  // service-account requests and genuinely unknown ids reach here, so the extra
  // query never touches the hot human/PAT path.
  const [sa] = await db
    .select({ id: serviceAccounts.serviceAccountId })
    .from(serviceAccounts)
    .where(
      and(
        eq(serviceAccounts.serviceAccountId, pid),
        eq(serviceAccounts.accountId, accountId),
        eq(serviceAccounts.status, 'active'),
      ),
    )
    .limit(1);
  if (!sa) return null;

  // AD86, fail closed: an agent that holds no live role row is a `member` of its workspace where `path_access` is on
  // (agent-default-role.ts `agentMemberFallback`). An `agent-default` row is a row: the default reach stays.
  if (customRows.length === 0 && assignmentRows.every((row) => row.objectType !== null || row.principalType !== 'service_account')) {
    const workspace = await agentMemberFallback(pid, accountId);
    const member = workspace ? systemRoles.byKey.get('project:member') : undefined;
    if (workspace && member) projectSystemRoleIds.set(workspace, [member.roleId]);
  }

  return {
    kind: 'service_account',
    isSuperAdmin: false,
    accountMfaRequired: false,
    accountSsoRequired: false,
    accountRoleKey: null,
    accountRoleActions: EMPTY_SET,
    groupIds: [],
    projectSystemRoleIds,
    customActions,
    customRoles: [...customRoles.values()],
  };
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();

const resolvePrincipalMemo = ttlMemo({
  ttlMs: TTL_MS,
  keyFn: (principal: PrincipalRef, accountId: string) => `${principal.id}|${accountId}`,
  loader: resolvePrincipalUncached,
  shouldCache: (rec) => rec !== null,
});
// Key is `${principalId}|…` so invalidateIamCacheForUser busts it, and a service
// account is its own principal id — one contract for both.
registerPrincipalScopedMemo(resolvePrincipalMemo);

export function resolvePrincipal(principal: PrincipalRef, accountId: string): Promise<PrincipalRecord | null> {
  return resolvePrincipalMemo(principal, accountId);
}

function accountRoleRank(key: string | null): number {
  if (key === 'owner') return 4;
  if (key === 'admin') return 3;
  if (key === 'member') return 2;
  if (key === 'guest') return 1;
  return 0;
}

/**
 * The system project role an account role reaches the account's one
 * workspace at without a project row (design.md §3.2 C3, "membership is
 * access"): `member` for an account member, `guest` for an account guest
 * (Drive-style Access Plan AD88). Owners and admins hold `manager`
 * implicitly ({@link isImplicitManager}); anything else, none.
 */
function implicitProjectTierKey(accountRoleKey: string | null): 'member' | 'guest' | null {
  return accountRoleKey === 'member' || accountRoleKey === 'guest' ? accountRoleKey : null;
}

/**
 * Whether the caller's effective system role on a project is the guest tier
 * (Drive-style Access Plan AD88). A guest sees only what is shared with them:
 * no object type's open default, no `project` grant ("everyone in the
 * workspace"), no My Kortix, and no general access. A guest who also holds a
 * stronger project role there (a split_pending account's grant) is that role.
 */
export function guestTier(systemRole: { key: string } | null, accountRoleKey: string | null): boolean {
  if (systemRole?.key === 'guest') return true;
  // An account guest on a split_pending workspace holds no implicit tier: a
  // custom project role alone must not lift them out of the guest rules.
  if (accountRoleKey !== 'guest') return false;
  return systemRole === null || (systemRole.key !== 'member' && systemRole.key !== 'manager');
}

/**
 * The principal's effective SYSTEM role on one project: the strongest of the
 * implicit account role, the direct assignment, and every group assignment.
 * This is the ONE fold — `deriveEffectiveProjectRole`, the inline fold in
 * `listAccessibleProjectsV2`, `foldEffectiveProjectAccess` and the route-local
 * copy in `accounts/iam/members.ts` were four implementations of it.
 */
function effectiveProjectRole(
  roles: SystemRoleIndex,
  rec: PrincipalRecord,
  projectId: string,
  /** The account's one live workspace (not split_pending), or null. */
  soleProjectId: string | null,
): { key: string; actions: ReadonlySet<string> } | null {
  let best: { key: string; actions: ReadonlySet<string> } | null = null;
  if (isImplicitManager(rec.accountRoleKey)) {
    const manager = roles.byKey.get('project:manager');
    if (manager) best = manager;
  } else if (implicitProjectTierKey(rec.accountRoleKey) && soleProjectId !== null && projectId === soleProjectId) {
    // MEMBERSHIP IS ACCESS (design.md §3.2 C3): an account member reaches the
    // account's one workspace at the member tier, an account guest at the
    // guest tier (AD88). A split_pending account has no sole workspace, so its
    // members keep per-project grants.
    const tier = roles.byKey.get(`project:${implicitProjectTierKey(rec.accountRoleKey)}`);
    if (tier) best = tier;
  }
  for (const roleId of rec.projectSystemRoleIds.get(projectId) ?? []) {
    const role = roles.byId.get(roleId);
    if (!role) continue;
    if (!best || projectRoleRank(role.key) > projectRoleRank(best.key)) best = role;
  }
  return best;
}

type SystemRoleIndex = Awaited<ReturnType<typeof loadSystemRoles>>;

function projectRoleRank(key: string): number {
  return key === 'manager' ? 3 : key === 'member' ? 2 : key === 'guest' ? 1 : 0;
}


/**
 * Allow-only union with the system role: an account-scoped custom role grants
 * the action on every project, a project-scoped one only on its own project.
 * There is no deny — a custom role can only ever ADD.
 */
/**
 * `customRoleAllows` on a project, under the guest tier (AD88, Strix review
 * 3): a custom role never lifts a person on the guest tier there. It grants
 * them only what the project guest role grants. Only a project member or
 * manager role assigned to the person lifts a guest.
 */
function guestCustomRoleAllows(
  roles: { byKey: ReadonlyMap<string, { actions: ReadonlySet<string> }> },
  rec: { kind: string; customActions: CustomAction[]; accountRoleKey: string | null },
  systemRole: { key: string } | null,
  action: string,
  obj: Obj,
): boolean {
  if (!customRoleAllows(rec, 'project', action, obj)) return false;
  if (rec.kind !== 'member' || !guestTier(systemRole, rec.accountRoleKey)) return true;
  if (!(roles.byKey.get('project:guest')?.actions.has(toLegacyAction(action)) ?? false)) return false;
  // Strix review 4: only a grant that names this project counts; an account-wide one shares nothing by name.
  return customRoleAllows({ customActions: projectScopedOnly(rec.customActions) }, 'project', action, obj);
}

/** The custom role actions granted on one project, never account-wide (a guest's reach, AD88). */
function projectScopedOnly(actions: CustomAction[]): CustomAction[] {
  return actions.filter((ca) => ca.scopeType === 'project');
}

export function customRoleAllows(
  rec: { customActions: CustomAction[] },
  scope: ScopeType,
  rawAction: string,
  rawObj: Obj,
): boolean {
  if (rec.customActions.length === 0) return false;
  const action = toLegacyAction(rawAction);
  const obj = normalizeObj(rawObj);
  for (const ca of rec.customActions) {
    if (ca.action !== action) continue;
    if (ca.scopeType === 'account') return true;
    if (scope === 'project' && obj.type === 'project' && ca.scopeType === 'project' && ca.scopeId === obj.id) {
      return true;
    }
  }
  return false;
}

// ─── Object grants ──────────────────────────────────────────────────────────

/**
 * Object types where an EMPTY grant map must never be cached, because a first
 * grant can still be written later and must take effect on every replica at
 * once. `agent` is CLOSED by unscoped default (mirrors the `object_policies`
 * seed): a stale empty map there reads as "still closed" and denies a member
 * who was just granted an agent for one TTL (measured on dev 2026-08-19:
 * create 403, then 201 ×3 after the TTL). `connection` is OPEN by unscoped
 * default but narrowable (`20260926172248000_share_access_project_principal.sql`):
 * before its first grant, "open" and "empty map" mean the same thing, but the
 * FIRST grant flips that — an empty map read afterwards on a replica that has
 * not seen the write means "still open to everyone", which is a stale
 * over-grant for anyone the new grant was meant to exclude, not a harmless
 * stale negative. `secret` is the same case: a value's audience (keyed by
 * `secret_id`, `projects/lib/secret-audience.ts`) is open until its first
 * grant. `skill`/`app`/`trigger` are OPEN by unscoped default and have no
 * per-object grant writer today, so their empty map can never go stale and
 * stays cache-eligible. Kept as a constant here because the
 * memo's caching rule must not itself depend on a DB read;
 * `unscopedDefaultFor` stays the source of truth for the VERDICT.
 */
const NEVER_CACHE_EMPTY_OBJECT_TYPES: ReadonlySet<string> = new Set(['agent', 'connection', 'secret']);

/**
 * Object types whose grants are never cached, empty or not. A secret value's
 * or connector account's audience narrows and widens per object, so a cached
 * map of any size on a replica that did not see the write is a stale over- or
 * under-grant: on the v0.13.52 gate (SEC-AUD-1/2/4) a value saved for a group
 * read as open to everyone, and a session holding a person-only value could be
 * shared. One indexed query per check is the price of every replica reading
 * the current audience.
 */
const NEVER_CACHE_OBJECT_TYPES: ReadonlySet<string> = new Set(['connection', 'secret']);

interface ObjectGrantPrincipal {
  principalType: string;
  principalId: string;
}

/**
 * (project, objectType) -> objectId -> the principals granted it.
 *
 * The EMPTY map is cached only for object types outside
 * `NEVER_CACHE_EMPTY_OBJECT_TYPES` — invalidation is per-process (each replica
 * busts its own cache on write), so caching an empty map for a type whose
 * first grant can still narrow it leaves every OTHER replica serving the
 * pre-grant state for up to one TTL. One extra indexed query per uncached
 * check is the price of a grant taking effect on every replica at once — the
 * same rule the legacy `loadProjectResourceGrants` memo already applies
 * (#6535).
 */
/**
 * `role_assignments.account_id` equals the account that owns `projectId`. A
 * project-scoped row written in another account grants nothing here; new ones
 * are refused at write time (`assertProjectInAccount`, and the
 * `role_assignments_project_account_guard` trigger).
 */
function projectAccountMatches(projectId: string) {
  return sql`${qualifiedColumn(roleAssignments.accountId)} = (select p.account_id from kortix.projects p where p.project_id = ${projectId}::uuid)`;
}

/**
 * AD88 (Strix review 11): the actions an agent session takes while a guest
 * stands in its request chain ({@link guestInChain}). An allow-list: reads
 * of what is shared (each read keeps its own object rule: path access, the
 * guest tier of `objectRuleFor`), the session's own chat, and the use of
 * shared agents and Apps. No workspace write is on it: agents, skills,
 * commands, triggers, secrets, connectors and their accounts, Apps, git,
 * settings, members, roles, tokens and billing. Every other action is
 * refused `guest_boundary`. Legacy (`project.*`) names; a workspace name is
 * mapped first (`toLegacyAction`).
 */
export const GUEST_CHAIN_ALLOWED: ReadonlySet<string> = new Set([
  'account.read',
  'project.read',
  'project.session.list',
  'project.session.read',
  'project.session.start',
  'project.session.stop',
  'project.agent.read',
  'project.app.read',
  'project.skill.read',
  'project.command.read',
  'project.file.read',
  'project.artifact.read',
  'project.connector.read',
  'project.model.read',
  'project.gitops.read',
]);

/** The people a request chain names: who an agent session acts for. */
export interface ChainInput {
  accountId: string;
  projectId: string;
  /** The session the request runs in, or null: then only `callerIds` count. */
  sessionId: string | null;
  /** The people the credential names: the token's own person and the person a turn runs for (`on_behalf_of`). */
  callerIds: readonly (string | null | undefined)[];
}

/** The chain of `actor`, a session credential, in session `sessionId` of `projectId`. */
export function actorChain(actor: Actor, sessionId: string | null, projectId: string, binding?: TokenBinding | null): ChainInput {
  const onBehalfOf = actor.credential.kind === 'agent_session' ? (actor.credential.onBehalfOfUserId ?? null) : null;
  // A session token with no service account (`pat`) carries its `on_behalf_of` on the binding (Strix review 12).
  return { accountId: actor.accountId, projectId, sessionId, callerIds: [actor.userId, onBehalfOf, binding?.onBehalfOfUserId ?? null] };
}

/** The guests of a request chain ({@link guestChainOf}). */
export interface GuestChain {
  /** The guests of the workspace among the chain's people now. */
  guests: string[];
  /** A guest stood in the chain before (`project_sessions.guest_reached_at`, sticky), up the starters. */
  marked: boolean;
  /** The session's agent by name (its row), when the chain has a session. */
  agentName?: string | null;
}

/**
 * AD88 (Strix review 11), the one guest predicate: the guests in a request's
 * chain. The chain's people are the credential's people ({@link ChainInput}
 * `callerIds`), and for session `sessionId` and each session up its chain of
 * starters (drives/session-reach.ts `STARTER_OF`): its creator, every person
 * a share of it names (a team's members included), the named members of its
 * Space and of its channel. A guest in the chain marks the session
 * (`guest_reached_at`, set once, never cleared): whoever prompted it once
 * may have left work in its box, so the session keeps acting for a guest
 * after the guest's reach ends, and so does every session it starts. One
 * read per request and chain; the guest verdict is memoized.
 */
export async function guestChainOf(input: ChainInput): Promise<GuestChain> {
  const callers = [...new Set(input.callerIds.filter((id): id is string => !!id))];
  const key = `guest-chain:${input.projectId}:${input.sessionId ?? ''}:${callers.join(',')}`;
  return requestMemo(key, async () => {
    const chain = input.sessionId
      ? await sessionChainPeople(input.accountId, input.projectId, input.sessionId)
      : { people: [], marked: false, selfMarked: false, anyGuest: true, agentName: null };
    const people = [...new Set([...callers, ...chain.people])];
    // An account that holds no guest role has no guest to find: no person is read.
    const verdicts = chain.anyGuest ? await Promise.all(people.map((id) => userIsGuestIn(id, input.accountId, input.projectId))) : people.map(() => false);
    const guests = people.filter((_, i) => verdicts[i]);
    // Strix review 14: a session a marked starter started carries the mark on its own row too, so a turn it writes
    // into another session ({@link markSessionGuestReachedByTurn} `viaSessionIds`) marks that session.
    if (input.sessionId && (guests.length > 0 || chain.marked) && !chain.selfMarked) await markGuestReached(input.projectId, input.sessionId);
    return { guests, marked: chain.marked || guests.length > 0, agentName: chain.agentName };
  });
}

/**
 * How a session's audiences resolve for the guests of its chain (AD88):
 * `alone` when a guest stands in the chain whom its agent does not stand in
 * for (`sessionStandsInFor`: the agent is not shared with them), or when the
 * chain is marked and no guest is in it now (the guest's reach ended; who it
 * was is not kept). `guest`: the guest to resolve as: the first one the
 * agent does not stand in for, else the first one, callers first. The agent
 * is its service account, or its name.
 */
export async function guestVerdictOf(
  chain: GuestChain,
  accountId: string,
  projectId: string,
  agent: { name: string | null } | { serviceAccountId: string },
): Promise<{ alone: boolean; guest: string | null }> {
  if (!chain.marked) return { alone: false, guest: null };
  for (const guest of chain.guests) {
    if (!(await sessionStandsInFor(guest, accountId, projectId, agent))) return { alone: true, guest };
  }
  return { alone: chain.guests.length === 0, guest: chain.guests[0] ?? null };
}

/**
 * The guest chain of a request's session token (AD88, Strix review 13): an `agent_session` credential, or a `pat`
 * bound to a session (`isAgentSessionToken`), with its session, its `on_behalf_of` and the agent it runs (the grant's,
 * else the session row's). Null for a request that is no session token: a person's own credential.
 */
export async function sessionTokenChain(actor: Actor, projectId: string): Promise<{ chain: GuestChain; agentName: string | null } | null> {
  const { binding } = await actingTokenBinding(actor);
  if (!isAgentSessionToken(actor, binding)) return null;
  const sessionId = actor.credential.kind === 'agent_session' ? (actor.credential.sessionId ?? binding?.sessionId ?? null) : (binding?.sessionId ?? null);
  const chain = await guestChainOf(actorChain(actor, sessionId, projectId, binding));
  const grantAgent = actor.credential.kind === 'agent_session' ? actor.credential.agentGrant?.agent : binding?.agentGrant?.agent;
  return { chain, agentName: grantAgent ?? chain.agentName ?? null };
}

/** Whether a guest stands in the request chain, now or before ({@link guestChainOf}). */
export async function guestInChain(input: ChainInput): Promise<boolean> {
  return (await guestChainOf(input)).marked;
}

/**
 * The people of session `sessionId` and of each session up its chain of
 * starters, and whether one of them carries the guest mark. Raw SQL: suites
 * stub `@kortix/db` with explicit export lists.
 */
async function sessionChainPeople(
  accountId: string,
  projectId: string,
  sessionId: string,
): Promise<{ people: string[]; marked: boolean; selfMarked: boolean; anyGuest: boolean; agentName: string | null }> {
  const starter = (a: string) => sql.raw(`coalesce(${a}.parent_session_id, ${a}.metadata->>'spawned_by_session')`);
  const result = await db.execute(sql`
    with recursive chain(session_id, starter, created_by, group_id, space_id, marked, depth) as (
      select s.session_id, ${starter('s')}, s.created_by, s.group_id, s.space_id, s.guest_reached_at is not null, 0
        from kortix.project_sessions s
       where s.session_id = ${sessionId} and s.project_id = ${projectId}::uuid
      union all
      select p.session_id, ${starter('p')}, p.created_by, p.group_id, p.space_id, p.guest_reached_at is not null, c.depth + 1
        from chain c
        join kortix.project_sessions p on p.project_id = ${projectId}::uuid and p.session_id = c.starter
       where c.depth < ${GUEST_CHAIN_DEPTH})
    select coalesce(bool_or(c.marked), false) as "marked",
           coalesce(bool_or(c.marked) filter (where c.depth = 0), false) as "selfMarked",
           array(
             select c2.created_by::text from chain c2 where c2.created_by is not null
             union
             select sg.principal_id::text from kortix.project_session_grants sg
              where sg.session_id in (select c3.session_id from chain c3) and sg.principal_type = 'member'
             union
             select gm.user_id::text from kortix.project_session_grants sg
               join kortix.account_group_members gm on gm.group_id = sg.principal_id
              where sg.session_id in (select c4.session_id from chain c4) and sg.principal_type = 'group'
             union
             select sm.user_id::text from kortix.project_session_group_members sm
              where sm.group_id in (select c5.group_id from chain c5 where c5.group_id is not null)
             union
             select cm.user_id::text from kortix.project_space_members cm
              where cm.space_id in (select c6.space_id from chain c6 where c6.space_id is not null)
             union
             -- Strix review 12: the person who made the Space, and who made the channel or holds the DM, has no member row.
             select g.created_by::text from kortix.project_session_groups g
              where g.group_id in (select c7.group_id from chain c7 where c7.group_id is not null) and g.created_by is not null
             union
             select sp.created_by::text from kortix.project_spaces sp
              where sp.space_id in (select c8.space_id from chain c8 where c8.space_id is not null) and sp.created_by is not null
             union
             select sp.dm_user_id::text from kortix.project_spaces sp
              where sp.space_id in (select c9.space_id from chain c9 where c9.space_id is not null) and sp.dm_user_id is not null
           ) as "people",
           exists (select 1 from kortix.role_assignments ra
                     join kortix.roles r on r.role_id = ra.role_id
                    where ra.account_id = ${accountId}::uuid and r.account_id is null and r.key = 'guest') as "anyGuest",
           (select s0.agent_name from kortix.project_sessions s0
             where s0.session_id = ${sessionId} and s0.project_id = ${projectId}::uuid) as "agentName"
      from chain c`);
  type Row = { marked: boolean; selfMarked: boolean; people: string[] | null; anyGuest: boolean; agentName: string | null };
  const rows = (result as unknown as { rows?: Row[] }).rows ?? (result as unknown as Row[]);
  // No session row: no people, and the callers are still read.
  return {
    people: rows[0]?.people ?? [],
    marked: rows[0]?.marked === true,
    selfMarked: rows[0]?.selfMarked === true,
    anyGuest: rows[0]?.anyGuest !== false,
    agentName: rows[0]?.agentName ?? null,
  };
}

/** How far up the chain of starters {@link sessionChainPeople} reads (drives/session-reach.ts `STARTER_DEPTH`). */
const GUEST_CHAIN_DEPTH = 32;

/** Sets the guest mark of session `sessionId` once. A write failure leaves the read's verdict standing. */
/**
 * AD88 (Strix review 12): the guest mark of a turn, before the box gets it.
 * A turn that a guest sends (`people`: the prompter and the delivery's
 * person), or that a session a guest reached wrote (`viaSessionIds`: a peer
 * message, a subagent's report), marks session `sessionId`, as does a guest
 * in its chain now. A guest's prompt reads no audience and may ask no
 * action outside the allow-list, so without this the guest leaves no mark.
 */
export async function markSessionGuestReachedByTurn(input: {
  sessionId: string;
  people: readonly (string | null | undefined)[];
  viaSessionIds?: readonly string[];
}): Promise<void> {
  const via = [...new Set(input.viaSessionIds ?? [])].filter((id) => id && id !== input.sessionId);
  const [row] = (await db.execute<{ account_id: string; project_id: string }>(sql`
    select s.account_id::text as account_id, s.project_id::text as project_id
      from kortix.project_sessions s where s.session_id = ${input.sessionId}`)) as unknown as Array<{ account_id: string; project_id: string }>;
  if (!row) return;
  // Strix review 14: a writing session is read by the one predicate, up its starters, so a child of a session a
  // guest reached passes the mark on even before its own row carries it.
  for (const sessionId of via) {
    if (await guestInChain({ accountId: row.account_id, projectId: row.project_id, sessionId, callerIds: [] })) {
      return markGuestReached(row.project_id, input.sessionId);
    }
  }
  await guestChainOf({ accountId: row.account_id, projectId: row.project_id, sessionId: input.sessionId, callerIds: input.people });
}

async function markGuestReached(projectId: string, sessionId: string): Promise<void> {
  await db
    .execute(sql`
      update kortix.project_sessions set guest_reached_at = now()
       where session_id = ${sessionId} and project_id = ${projectId}::uuid and guest_reached_at is null`)
    .catch(() => undefined);
}

/**
 * AD88: whether session credential `actor` acts for a guest of `projectId` in
 * session `sessionId` ({@link guestInChain}). Kept for the callers that ask
 * with an actor.
 */
export async function sessionActsForGuest(actor: Actor, sessionId: string | null | undefined, projectId: string): Promise<boolean> {
  return guestInChain(actorChain(actor, sessionId ?? null, projectId));
}

/** The person a read resolves as when it resolves as nobody: no row names this id. */
export const NOBODY_ID = '00000000-0000-0000-0000-000000000000';

/**
 * AD88 (Strix review 14), the reader side of the one guest predicate: who a
 * request reads as in a SQL fold (the session list, a project read view,
 * private work, Spaces, channels). `bound` is the credential's session
 * (`callerKortixSessionId`), null for a person's own credential: then the
 * person reads as themselves, a guest when their role says so. A session
 * token whose chain is marked ({@link guestChainOf}) reads as the guest of the
 * chain ({@link guestVerdictOf}), and as nobody when no one guest remains. An
 * agent shared with that guest acts within its own allow-list; the reach of
 * the person who started the session never passes to the guest.
 */
export async function readerOf(input: {
  userId: string;
  accountId: string;
  projectId: string;
  bound: string | null | undefined;
}): Promise<{ userId: string; guest: boolean }> {
  if (input.bound) {
    const chain = await guestChainOf({ accountId: input.accountId, projectId: input.projectId, sessionId: input.bound, callerIds: [input.userId] });
    if (chain.marked) {
      const verdict = await guestVerdictOf(chain, input.accountId, input.projectId, { name: chain.agentName ?? null });
      return { userId: verdict.guest ?? NOBODY_ID, guest: true };
    }
  }
  return { userId: input.userId, guest: await userIsGuestIn(input.userId, input.accountId, input.projectId) };
}

/**
 * The person who launched a session, or null: a session Kortix launched
 * (a trigger or a channel run, recorded as its agent's service account) or
 * no session. Raw SQL: suites stub `@kortix/db` with explicit export lists.
 */
async function sessionLauncherOf(sessionId: string | null | undefined): Promise<string | null> {
  if (!sessionId) return null;
  const result = await db.execute<{ created_by: string | null }>(sql`
    select s.created_by from kortix.project_sessions s
     where s.session_id = ${sessionId}
       and s.created_by is not null
       and not exists (select 1 from kortix.service_accounts sa where sa.service_account_id = s.created_by)
     limit 1
  `);
  const rows = (result as unknown as { rows?: Array<{ created_by: string | null }> }).rows ?? (result as unknown as Array<{ created_by: string | null }>);
  return rows[0]?.created_by ?? null;
}

const loadObjectGrants = ttlMemo({
  ttlMs: TTL_MS,
  keyFn: (projectId: string, objectType: string) => `${projectId}|${objectType}`,
  loader: async (projectId: string, objectType: string) => {
    const rows = await db
      .select({
        objectId: roleAssignments.objectId,
        principalType: roleAssignments.principalType,
        principalId: roleAssignments.principalId,
      })
      .from(roleAssignments)
      .where(
        and(
          objectGrantScoped(),
          eq(roleAssignments.scopeId, projectId),
          // Only rows written in the project's own account count.
          projectAccountMatches(projectId),
          eq(roleAssignments.objectType, objectType),
          or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`)),
        ),
      );
    const map = new Map<string, ObjectGrantPrincipal[]>();
    for (const r of rows) {
      if (!r.objectId) continue;
      const entry = { principalType: r.principalType, principalId: r.principalId };
      const list = map.get(r.objectId);
      if (list) list.push(entry);
      else map.set(r.objectId, [entry]);
    }
    return map;
  },
  shouldCache: (map, _projectId, objectType) =>
    !NEVER_CACHE_OBJECT_TYPES.has(objectType) && (map.size > 0 || !NEVER_CACHE_EMPTY_OBJECT_TYPES.has(objectType)),
});
registerProjectScopedMemo(loadObjectGrants);

export { loadObjectGrants };

/**
 * workspace id -> the account that owns it, or null for an unknown id. The
 * account half of the workspace reach rule. Positive-only: a workspace that
 * does not exist yet must resolve on the next request. A transfer moves a
 * project to another account and busts this through the project-scoped
 * invalidation every project write already calls.
 */
const workspaceAccountMemo = ttlMemo({
  ttlMs: TTL_MS,
  keyFn: (workspaceId: string) => `${workspaceId}|account`,
  loader: async (workspaceId: string): Promise<string | null> => {
    if (!isUuid(workspaceId)) return null;
    return accountKeyOfWorkspace(workspaceId);
  },
  shouldCache: (accountId) => accountId !== null,
});
registerProjectScopedMemo(workspaceAccountMemo);

function workspaceAccountOf(workspaceId: string): Promise<string | null> {
  return workspaceAccountMemo(workspaceId);
}

/**
 * The actions an OWNER keeps on a closing workspace: read it, read its billing,
 * and restore it (restore and cancel-deletion assert `account.delete`).
 */
export const CLOSING_OWNER_ACTIONS: ReadonlySet<string> = new Set([
  'project.read',
  'account.read',
  'billing.read',
  'account.delete',
]);

/**
 * The principal's role in workspace W, on the one ladder (design.md §3.2 C3):
 *   owner / admin  the account-scope system role;
 *   manager        project `manager` on W, directly or through a group;
 *   member         an account member of a 1:1 (or project-less) workspace, or
 *                  a project `member` grant on W (a split_pending account), or
 *                  a custom role that reads W;
 *   guest          an account guest of a 1:1 (or project-less) workspace, or
 *                  a project `guest` grant on W (AD88);
 *   null           no access, and on a closing workspace everyone but owners.
 * The list, the record and the Members table all call this one function.
 */
export async function workspaceRoleFor(actor: Actor, workspaceId: string): Promise<WorkspaceRole | null> {
  const id = workspaceId.toLowerCase();
  // A project-less workspace's id is its account id (C1).
  const accountId = (await workspaceAccountOf(id)) ?? id;
  if (isImpersonatingAccount(actor.userId, accountId)) return 'owner';
  if (isImpersonationBlockedAccount(actor.userId, accountId)) return null;
  const [rec, facts] = await Promise.all([
    resolvePrincipal(actingPrincipal(actor), accountId),
    workspaceFactsOf(accountId),
  ]);
  if (!rec) return null;
  if (rec.accountRoleKey === 'owner') return 'owner';
  if (facts.closing) return null;
  if (rec.accountRoleKey === 'admin') return 'admin';
  const roles = await loadSystemRoles();
  const projectRoleKeys = (rec.projectSystemRoleIds.get(id) ?? []).map((roleId) => roles.byId.get(roleId)?.key);
  if (projectRoleKeys.includes('manager')) return 'manager';
  if (rec.accountRoleKey === 'member' && (facts.soleProjectId === id || id === accountId)) return 'member';
  if (projectRoleKeys.includes('member')) return 'member';
  // AD88 (Strix review 3): a custom role never lifts an account guest above the guest rung.
  // An account-wide grant names no project, so it gives an account guest none (Strix review 4).
  if (rec.accountRoleKey === 'guest') {
    if (customRoleAllows({ customActions: projectScopedOnly(rec.customActions) }, 'project', 'project.read', { type: 'project', id })) return 'guest';
  } else if (customRoleAllows(rec, 'project', 'project.read', { type: 'project', id })) return 'member';
  if (rec.accountRoleKey === 'guest' && (facts.soleProjectId === id || id === accountId)) return 'guest';
  if (projectRoleKeys.includes('guest')) return 'guest';
  return null;
}

/**
 * Whether `actor` reaches project `projectId` as a guest (Drive-style Access
 * Plan AD88, {@link guestTier}): its effective system role there is `guest`.
 * The question every "everyone in the workspace" audience asks before it
 * counts the caller in: a session or App shared with the project, a general
 * access row. A connector account or secret open to the project still reaches
 * a guest's session through its agent (AD87: they act through the agent); a
 * guest holds no secret or connector action of their own. False for an
 * operator acting as the account, a service account and a principal that does
 * not reach the project. Reads IAM's memos only.
 */
export async function actsAsGuest(actor: Actor, projectId: string): Promise<boolean> {
  if (isImpersonatingAccount(actor.userId, actor.accountId)) return false;
  return guestIn(actingPrincipal(actor), actor.accountId, projectId);
}

/**
 * The rung of the workspace ladder (`WORKSPACE_ROLES`) that a service
 * account holds in project `projectId` from its own system roles, the best
 * one: its account role (owner, admin, guest) and its project roles (manager,
 * member, guest). Null: it holds none, or a custom role only. Drive-style
 * Access Plan AD86 binds one to every agent (B5); AD87 reads it.
 */
export async function serviceAccountLadderRole(serviceAccountId: string, accountId: string, projectId: string): Promise<WorkspaceRole | null> {
  const [rec, roles] = await Promise.all([resolvePrincipal({ type: 'service_account', id: serviceAccountId }, accountId), loadSystemRoles()]);
  if (!rec) return null;
  const keys = [rec.accountRoleKey, ...(rec.projectSystemRoleIds.get(projectId) ?? []).map((roleId) => roles.byId.get(roleId)?.key)];
  let best: WorkspaceRole | null = null;
  for (const key of keys) {
    if (!key || !(WORKSPACE_ROLES as readonly string[]).includes(key)) continue;
    if (best === null || workspaceRoleRank(key as WorkspaceRole) > workspaceRoleRank(best)) best = key as WorkspaceRole;
  }
  return best;
}

/** {@link actsAsGuest} for a person by id: a share audience that knows the user and the account, not a request. */
export function userIsGuestIn(userId: string, accountId: string, projectId: string): Promise<boolean> {
  return guestIn({ type: 'user', id: userId }, accountId, projectId);
}

/**
 * AD88 (Strix review 7): whether a session of an agent stands in for person
 * `userId`, so its agent's connectors, connection accounts and secrets reach
 * them. Anyone who is no guest: yes. A guest: only while they may run the
 * agent now, the agent gate's rule (it is shared with them by name). A member
 * demoted to guest after starting the session, or a guest whose share of the
 * agent was taken back, keeps none of its agent's reach through it.
 * `agent`: the agent's name, or its service account in the project.
 */
export async function sessionStandsInFor(
  userId: string,
  accountId: string,
  projectId: string,
  agent: { name: string | null } | { serviceAccountId: string },
): Promise<boolean> {
  if (!(await userIsGuestIn(userId, accountId, projectId))) return true;
  const name = 'name' in agent ? agent.name : await agentNameOfServiceAccount(accountId, projectId, agent.serviceAccountId);
  if (!name) return false;
  return (await filterAccessibleObjects(actorForUser(userId, accountId), projectId, 'agent', [name])).length > 0;
}

async function agentNameOfServiceAccount(accountId: string, projectId: string, serviceAccountId: string): Promise<string | null> {
  if (!isUuid(serviceAccountId)) return null;
  const [row] = await db
    .select({ agentName: serviceAccounts.agentName })
    .from(serviceAccounts)
    .where(and(eq(serviceAccounts.serviceAccountId, serviceAccountId), eq(serviceAccounts.accountId, accountId), eq(serviceAccounts.projectId, projectId)))
    .limit(1);
  return row?.agentName ?? null;
}

async function guestIn(principal: PrincipalRef, accountId: string, projectId: string): Promise<boolean> {
  const [rec, facts] = await Promise.all([resolvePrincipal(principal, accountId), workspaceFactsOf(accountId)]);
  if (!rec || rec.kind !== 'member' || rec.isSuperAdmin) return false;
  return guestTier(effectiveProjectRole(await loadSystemRoles(), rec, projectId, facts.soleProjectId), rec.accountRoleKey);
}

/**
 * Who the acting principal of `actor` is for a config general access row
 * (Drive-style Access Plan AD40, AD43), in project `projectId`:
 * - `reaches`: it reaches the project (`authorize` allows `project.read`, so
 *   every gate of the engine holds: the key scope, the token's workspace,
 *   SSO, account MFA, a closing workspace). A `project` row reaches it. False:
 *   no general row reaches it, and it manages nothing.
 * - `ownerOrAdmin`: a workspace owner or admin, a super-admin, or an operator
 *   acting as the account: it manages every config path (AD43).
 * - `roleIds`: the roles it holds there, a `role` row's audience: its
 *   project system roles (direct or through a team), the project `manager`
 *   role an owner or admin holds implicitly, and its custom roles of account
 *   scope or of this project.
 * Reads the memos IAM already holds for the request (`resolvePrincipal`, the
 * system roles); no new query.
 */
export async function configAudienceOf(actor: Actor, projectId: string): Promise<ConfigAudience> {
  const reach = await authorize(actor, 'project.read', { type: 'project', id: projectId });
  if (!reach.allowed) return NO_CONFIG_AUDIENCE;
  // AD88 (Strix review 13): a session token a guest reaches is a guest's, whoever its person is (a super-admin too):
  // no general row, no role's row, no owner or admin manage.
  if ((await sessionTokenChain(actor, projectId))?.chain.marked) return { reaches: true, ownerOrAdmin: false, roleIds: new Set(), guest: true };
  if (reach.reason === 'super_admin' || reach.reason === 'impersonation') return { reaches: true, ownerOrAdmin: true, roleIds: new Set(), guest: false };
  const rec = await resolvePrincipal(actingPrincipal(actor), actor.accountId);
  if (!rec) return NO_CONFIG_AUDIENCE;
  const roleIds = new Set(rec.projectSystemRoleIds.get(projectId) ?? []);
  const roles = await loadSystemRoles();
  if (isImplicitManager(rec.accountRoleKey)) {
    const manager = roles.byKey.get('project:manager');
    if (manager) roleIds.add(manager.roleId);
  }
  for (const held of rec.customRoles) if (held.scopeType === 'account' || held.scopeId === projectId) roleIds.add(held.roleId);
  // AD88: a guest gets no general access, the workspace's row or a role's: only grants that name them.
  const guest = guestTier(effectiveProjectRole(roles, rec, projectId, (await workspaceFactsOf(actor.accountId)).soleProjectId), rec.accountRoleKey);
  return { reaches: true, ownerOrAdmin: isImplicitManager(rec.accountRoleKey), roleIds, guest };
}

/** {@link configAudienceOf}'s answer. */
export interface ConfigAudience {
  reaches: boolean;
  ownerOrAdmin: boolean;
  roleIds: ReadonlySet<string>;
  /**
   * The principal reaches the project as a guest (Drive-style Access Plan
   * AD88, {@link guestTier}): no general access row reaches it, the
   * workspace's or a role's, on config paths or Files folders. Absent: false.
   */
  guest?: boolean;
}

const NO_CONFIG_AUDIENCE: ConfigAudience = { reaches: false, ownerOrAdmin: false, roleIds: new Set() };

/** Test hook: drop the principal + object-grant memos. */
export function clearAuthorizeCaches(): void {
  resolvePrincipalMemo.clear();
  loadObjectGrants.clear();
  workspaceAccountMemo.clear();
  clearWorkspaceFacts();
}
