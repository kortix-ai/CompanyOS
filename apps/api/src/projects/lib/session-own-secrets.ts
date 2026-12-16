/**
 * A person's own secrets on top of the agent's, in their own private session
 * (Drive-style Access Plan, decision AD97: "a person may add their own
 * secrets to their session on top of the agent's"). With `path_access` on, the
 * session's person may name in its `secrets_allowlist` an identifier outside
 * the running agent's `secrets` grant when it is theirs:
 *
 *   - a value of theirs: their active personal override of the identifier;
 *   - a shared value whose audience reaches them as a person
 *     (`secret-audience.ts` reach `person`: named for them or their team, or
 *     a narrowed value an owner or admin reaches).
 *
 * A value shared with everyone (no audience) is the workspace's, not theirs:
 * outside the agent's grant it stays refused (`NOT_IN_AGENT_GRANT`), as
 * before. The addition holds only while the session has a person (the
 * on-behalf-of human of a PRIVATE session, `resolveSessionPersonalOwner`
 * strict): a trigger run, a shared session and a session after a foreign
 * prompt have none, so they never receive it. It is decided per session, at
 * every delivery site, from the stored allowlist; nothing is copied anywhere.
 * Flag off: the grant is the ceiling, exactly as before.
 */
import { projectSecrets } from '@kortix/db';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { projectFeatureFlagEnabled } from '../../feature-flags/for-project';
import { projectSecretRowNotMoved } from '../../secrets/llm-credential-ledger';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { notBrowserLogin } from '../secrets';
import { resolveSessionPersonalOwner } from './personal-resources';
import { loadSecretReach } from './secret-audience';

type GrantEnv = string[] | 'all' | undefined;

/** The identifiers of `allowlist` that `grant` (a list) does not admit; none for an unrestricted grant. */
export function outsideGrant(grant: GrantEnv, allowlist: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(grant) || !allowlist?.length) return [];
  const admitted = new Set(grant.map((id) => id.toUpperCase()));
  return allowlist.filter((id) => !admitted.has(id.toUpperCase()));
}

/**
 * Which of `among` are `personId`'s own in `projectId` (see the header): one
 * read of the rows of those identifiers, and the audience reach only when a
 * shared row could be theirs.
 */
export async function ownSecretIdentifiers(input: {
  projectId: string;
  accountId?: string | null;
  personId: string;
  among: readonly string[];
}): Promise<string[]> {
  if (input.among.length === 0) return [];
  const rows = await db
    .select({ secretId: projectSecrets.secretId, identifier: projectSecrets.identifier, ownerUserId: projectSecrets.ownerUserId, active: projectSecrets.active })
    .from(projectSecrets)
    .where(
      and(
        eq(projectSecrets.projectId, input.projectId),
        eq(projectSecrets.scope, 'runtime'),
        inArray(projectSecrets.identifier, [...input.among]),
        or(isNull(projectSecrets.ownerUserId), eq(projectSecrets.ownerUserId, input.personId)),
        notBrowserLogin(),
        projectSecretRowNotMoved(),
      ),
    );
  if (rows.length === 0) return [];
  const own = new Set(rows.filter((row) => row.ownerUserId === input.personId && row.active).map((row) => row.identifier));
  const shared = rows.filter((row) => row.ownerUserId === null && !own.has(row.identifier));
  if (shared.length > 0) {
    const reachOf = await loadSecretReach({ projectId: input.projectId, accountId: input.accountId ?? null, subject: { personId: input.personId, agentId: null } });
    for (const row of shared) if (reachOf(row.secretId) === 'person') own.add(row.identifier);
  }
  return input.among.filter((id) => own.has(id));
}

/**
 * The running agent's grant `grantEnv`, widened by the identifiers of the
 * session's allowlist that are its person's own (AD97). Every delivery site
 * passes the result to `intersectSecretGrants` with the same allowlist, so a
 * session receives (grant ∩ allowlist) ∪ its person's own named ones. No read
 * unless the allowlist names an identifier outside a list grant. A read that
 * fails adds nothing (fail closed: the agent's grant alone, as before).
 */
export async function sessionGrantWithOwnSecrets(input: {
  projectId: string;
  sessionId: string;
  accountId?: string | null;
  grantEnv: GrantEnv;
  allowlist: readonly string[] | null | undefined;
}): Promise<GrantEnv> {
  const outside = outsideGrant(input.grantEnv, input.allowlist);
  if (outside.length === 0) return input.grantEnv;
  try {
    if (!(await projectFeatureFlagEnabled(input.projectId, 'path_access'))) return input.grantEnv;
    const personId = await resolveSessionPersonalOwner({
      projectId: input.projectId,
      sessionId: input.sessionId,
      accountId: input.accountId ?? null,
      legacyUserId: null,
      strict: true,
    });
    if (!personId) return input.grantEnv;
    const own = await ownSecretIdentifiers({ projectId: input.projectId, accountId: input.accountId, personId, among: outside });
    return own.length > 0 ? [...(input.grantEnv as string[]), ...own] : input.grantEnv;
  } catch (error) {
    logger.warn('[secrets] the own secrets of a session could not be read; the agent grant alone applies', {
      projectId: input.projectId,
      sessionId: input.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return input.grantEnv;
  }
}

/**
 * The identifiers of `requested` outside the agent's grant that `callerUserId`
 * may add to session `sessionId` (AD97): only the session's own person, in
 * their own private session, with `path_access` on, and only their own.
 * The rescope route widens the ceiling it checks by these.
 */
export async function ownSecretsCallerMayAdd(input: {
  projectId: string;
  sessionId: string;
  accountId: string;
  callerUserId: string;
  /** `path_access` of the workspace, from the project row the route loaded. */
  pathAccess: boolean;
  grantEnv: GrantEnv;
  requested: readonly string[] | null;
}): Promise<string[]> {
  if (!input.pathAccess) return [];
  const outside = outsideGrant(input.grantEnv, input.requested);
  if (outside.length === 0) return [];
  const personId = await resolveSessionPersonalOwner({
    projectId: input.projectId,
    sessionId: input.sessionId,
    accountId: input.accountId,
    legacyUserId: null,
    strict: true,
  });
  if (!personId || personId !== input.callerUserId) return [];
  return ownSecretIdentifiers({ projectId: input.projectId, accountId: input.accountId, personId, among: outside });
}
