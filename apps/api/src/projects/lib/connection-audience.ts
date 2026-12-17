/**
 * Who may USE a shared connector account — its audience — resolved for one
 * person. The rule that consumes it is `connectionIsReachable`
 * (`connection-access.ts`); this module only reads the grants.
 *
 * The audience is `connection` object grants in `kortix.role_assignments`, the
 * one grant store, written through `assignRole` like every other grant. A
 * shared account with no grant stays usable by the whole project, exactly as
 * before grants existed, so no existing row changes meaning.
 */
// A namespace import, not named ones: `session-connector-bindings.ts` imports
// this module, and suites that stub `iam/authorize` with an explicit export
// list would otherwise fail to LINK on a name they omit. Every stub returns an
// empty grant map and no guest, which answers `open` before the others are touched.
import * as iamAuthorize from '../../iam/authorize';
import type { ConnectionAudienceReach } from './connection-access';

interface AudienceGrant {
  principalType: string;
  principalId: string;
}

/** One shared account's grants, resolved for one person and, optionally, the
 *  calling session's agent (its service account). A grant to the agent wins:
 *  it reaches every session of that agent, shared ones included, while the
 *  person's own grant reaches only a private session. Answering `in` when both
 *  are named refused the account in a shared session of the very agent it was
 *  shared with (`connector_not_shared`). */
export function audienceReachOf(
  grants: readonly AudienceGrant[] | undefined,
  userId: string | null,
  groupIds: ReadonlySet<string>,
  agentId: string | null = null,
  /** The person is a workspace owner or admin: admin roles reach every shared account. */
  personIsManager = false,
  /** The person is a guest (AD88, `userIsGuestIn`). */
  personIsGuest = false,
): ConnectionAudienceReach {
  // AD88: a guest is never "everyone in the workspace". Without an agent that
  // stands in for them (a shared agent's session), only a grant that names
  // them or their team reaches them.
  const guestAlone = personIsGuest && !agentId;
  if (!guestAlone) {
    if (!grants || grants.length === 0) return 'open';
    if (grants.some((grant) => grant.principalType === 'project')) return 'open';
  }
  if (!grants) return 'out';
  if (agentId && grants.some((grant) => grant.principalType === 'service_account' && grant.principalId === agentId)) {
    return 'agent';
  }
  if (userId && personIsManager) return 'in';
  if (userId && grants.some((grant) => iamAuthorize.objectGrantReaches(grant, userId, groupIds, guestAlone))) return 'in';
  return 'out';
}

/**
 * The person a call acts for, whose audience membership decides: the
 * `on_behalf_of` human under an agent principal, nobody for any other service
 * account, else the acting user.
 */
export function audiencePersonId(input: {
  actingUserId: string;
  actingPrincipalIsServiceAccount: boolean;
  agentPrincipal?: { onBehalfOfUserId: string | null; agentId?: string | null } | null;
}): string | null {
  if (input.agentPrincipal) return input.agentPrincipal.onBehalfOfUserId;
  if (input.actingPrincipalIsServiceAccount) return null;
  return input.actingUserId || null;
}

/**
 * Every shared account's audience in one project, for one person. Two memoized
 * reads: the project's `connection` grants and the person's groups. A project
 * with no narrowed account answers `open` without the second read.
 */
export async function loadConnectionAudience(input: {
  projectId: string;
  accountId: string;
  userId: string | null;
  /** The calling session's agent service account, when it acts as one. */
  agentId?: string | null;
  /**
   * The session the call runs in, and the people the call's token names (its
   * user and `on_behalf_of`). AD88 (Strix review 11): the one guest predicate
   * (iam/authorize.ts `guestChainOf`). A guest in the chain: the audience
   * resolves as that guest, whoever runs the turn. One its agent does not
   * stand in for (`sessionGuestVerdict`, the secrets' verdict): no agent, no
   * account open to everyone, only a grant that names the guest.
   */
  session?: { sessionId: string; callerIds: readonly (string | null | undefined)[] } | null;
}): Promise<ConnectionAudienceOf> {
  let userId = input.userId ? input.userId : null;
  let alone = false;
  let chainPerson: string | null | undefined;
  if (input.session) {
    // Loaded on use: suites that stub `iam/authorize` link this module with no session read.
    const { sessionGuestVerdict } = await import('./secret-audience');
    const verdict = await sessionGuestVerdict(input.projectId, input.accountId, input.session.sessionId, input.agentId ?? null, input.session.callerIds);
    alone = verdict.alone;
    // A guest in the chain: the audience resolves as that guest, never as the session's creator. A chain a guest
    // reached that holds no guest now (Strix review 12): as nobody, so no grant of the creator's reaches.
    if (verdict.guest) userId = verdict.guest;
    else if (verdict.alone) userId = null;
    // AD88 (Strix review 16): a member's own account answers to the same person (connectionIsReachable).
    if (verdict.guest || verdict.alone) chainPerson = verdict.guest ?? null;
  }
  const withChain = (reach: (connectionId: string) => ConnectionAudienceReach): ConnectionAudienceOf =>
    chainPerson === undefined ? reach : Object.assign(reach, { chainPerson });
  const [grants, guest] = await Promise.all([
    iamAuthorize.loadObjectGrants(input.projectId, 'connection'),
    // AD88: only a person can be closed out as a guest.
    alone || (userId ? iamAuthorize.userIsGuestIn(userId, input.accountId, input.projectId) : false),
  ]);
  // AD88 (Strix review 7): the session's agent stands in for a guest only while
  // they may still run it. A member demoted to guest is the guest alone.
  const agentId =
    alone || (input.agentId && guest && userId && !(await iamAuthorize.sessionStandsInFor(userId, input.accountId, input.projectId, { serviceAccountId: input.agentId })))
      ? null
      : (input.agentId ?? null);
  if (grants.size === 0 && !guest) return withChain(() => 'open');
  const record = userId
    ? await iamAuthorize.resolvePrincipal({ type: 'user', id: userId }, input.accountId)
    : null;
  const groupIds = new Set(record?.groupIds ?? []);
  // An owner or admin holds `*`: as a person (never through an agent) they reach every shared account.
  // Not in a session that acts for a guest alone: there only a grant that names the caller reaches.
  const manager = !alone && record?.kind === 'member' && iamAuthorize.isImplicitManager(record.accountRoleKey ?? null);
  return withChain((objectId) => audienceReachOf(grants.get(objectId), userId, groupIds, agentId, manager, guest));
}

/**
 * A row's audience (`loadConnectionAudience`). `chainPerson` is set only in a
 * session a guest reached (AD88, Strix review 16): the person the chain
 * resolves as, the guest, or null (nobody). A member's own account then
 * answers to that person only, never to the session's creator.
 */
export type ConnectionAudienceOf = ((connectionId: string) => ConnectionAudienceReach) & { readonly chainPerson?: string | null };
