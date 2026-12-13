/**
 * Who a Kortix credential names to an App: the person, the agent, or both.
 *
 * One rule for every place Kortix tells an App who is calling: the sign-in
 * token (`POST /apps/:appId/token`, `/_kortix/token`), the viewer endpoint
 * (`/_kortix/viewer`) and the signed header on a proxied request.
 *
 *   - A person's own credential (browser, PAT): the person. No agent.
 *   - An agent session that acts for a person (`on_behalf_of`, set only for a
 *     session that person started or prompted): the PERSON, with the agent
 *     named beside them (`act` in a token, `agent` in the header). An App
 *     that ignores the agent treats the call as that person's.
 *   - An unattended agent session (trigger, schedule, channel) or an agent
 *     key: the AGENT alone. No person, no role, no groups.
 *   - A direct service-account bearer: that service account. No agent.
 *
 * The person is named only when they may open the App themselves
 * (`appAccessibleToUser`, role only). Otherwise the agent alone is named: an
 * agent never carries a person into an App that person cannot open.
 *
 * Kortix still decides whether the call gets in at all: the App gate judges
 * the credential (person ∩ agent grant, or the agent's own authority). This
 * module only decides what the App is told.
 */
import type { Actor } from '../iam/actor';
import { appAccessibleToUser } from './access';
import type { TokenSubject } from './tokens';
import { resolveAppViewerIdentity } from './viewer';

/** The agent behind a call. */
export interface AppCallerAgent {
  /** The agent's service account. Null for a session that has none (My Kortix). */
  serviceAccountId: string | null;
  /** The agent's name in the workspace (`agents.<name>`). Null when unknown. */
  name: string | null;
  /** The session the call came from. Null for an agent key. */
  sessionId: string | null;
}

export interface AppCaller {
  /** The id the App sees as the caller (`sub`, `userId`): the person, else the agent's service account. */
  subjectUserId: string;
  /** The person the call is for, or null when an agent calls for nobody. */
  personUserId: string | null;
  /** The agent making the call, or null for a person's own call. */
  agent: AppCallerAgent | null;
}

/** The facts of one credential, as the token row or the request's actor holds them. */
export interface AppCallerCredential {
  /** The token's user: the person, the launcher, or a service account. */
  userId: string;
  serviceAccountId?: string | null;
  sessionId?: string | null;
  onBehalfOfUserId?: string | null;
  /** A direct `kortix_sa_` bearer: `userId` is that service account. */
  serviceAccount?: boolean;
}

/**
 * Pure: who the credential names, before the App's own check on the person.
 * `agentName` is the service account's agent name, when it has one.
 */
export function decideAppCaller(credential: AppCallerCredential, agentName: string | null = null): AppCaller {
  if (credential.serviceAccount) {
    return { subjectUserId: credential.userId, personUserId: null, agent: null };
  }
  const serviceAccountId = credential.serviceAccountId ?? null;
  const sessionId = credential.sessionId ?? null;
  if (!serviceAccountId && !sessionId) {
    return { subjectUserId: credential.userId, personUserId: credential.userId, agent: null };
  }
  const agent: AppCallerAgent = { serviceAccountId, name: serviceAccountId ? agentName : null, sessionId };
  const personUserId = credential.onBehalfOfUserId ?? null;
  if (personUserId) return { subjectUserId: personUserId, personUserId, agent };
  // Nobody to name: the agent's service account. A session with no service
  // account (My Kortix) names its session, never the token user: on an
  // unattended run that user is only the account-owner stand-in.
  return { subjectUserId: serviceAccountId ?? `session:${sessionId}`, personUserId: null, agent };
}

export interface AppCallerApp {
  appId: string;
  accountId: string;
  projectId: string;
  accessMode: string;
  createdBy: string | null;
}

export interface AppCallerDependencies {
  agentNameOf(accountId: string, serviceAccountId: string): Promise<string | null>;
  personMayOpenApp(app: AppCallerApp, userId: string): Promise<boolean>;
}

const DEFAULT_DEPENDENCIES: AppCallerDependencies = {
  // Loaded on use: the App gate's hot path, and every hand-written module mock
  // of it, does not need the service-account repository.
  agentNameOf: async (accountId, serviceAccountId) => {
    const { getServiceAccount } = await import('../repositories/service-accounts');
    return (await getServiceAccount(accountId, serviceAccountId))?.agentName ?? null;
  },
  personMayOpenApp: (app, userId) => appAccessibleToUser(app, userId),
};

/**
 * Who `credential` names to `app`. An agent's person is named only when that
 * person may open the App; otherwise the agent alone is named.
 */
export async function resolveAppCaller(
  app: AppCallerApp,
  credential: AppCallerCredential,
  overrides: Partial<AppCallerDependencies> = {},
): Promise<AppCaller> {
  const deps = { ...DEFAULT_DEPENDENCIES, ...overrides };
  const agentName = credential.serviceAccountId && !credential.serviceAccount
    ? await deps.agentNameOf(app.accountId, credential.serviceAccountId).catch(() => null)
    : null;
  const caller = decideAppCaller(credential, agentName);
  if (!caller.agent || !caller.personUserId) return caller;
  if (await deps.personMayOpenApp(app, caller.personUserId).catch(() => false)) return caller;
  return decideAppCaller({ ...credential, onBehalfOfUserId: null }, agentName);
}

/**
 * The sign-in token subject for `caller`: the person's profile when a person
 * is named, and `kind: 'agent'` with the agent whenever an agent calls.
 */
export async function appCallerTokenSubject(accountId: string, caller: AppCaller): Promise<TokenSubject> {
  const profile = caller.personUserId
    ? await resolveAppViewerIdentity(caller.personUserId, accountId)
    : { email: null };
  return {
    userId: caller.subjectUserId,
    ...profile,
    ...(caller.agent ? { kind: 'agent' as const, agent: caller.agent } : {}),
  };
}

/**
 * The credential facts of a request's actor. `onBehalfOfUserId` is the value
 * the auth middleware read for this request (`getRequestOnBehalfOf`): it
 * changes per turn, so no memo carries it.
 */
export async function callerCredentialOf(actor: Actor, onBehalfOfUserId: string | null): Promise<AppCallerCredential> {
  const c = actor.credential;
  if (c.kind === 'service_account') return { userId: c.serviceAccountId, serviceAccount: true };
  if (c.kind === 'agent_session') {
    return {
      userId: actor.userId,
      serviceAccountId: c.serviceAccountId,
      sessionId: c.serviceAccountKey ? null : c.sessionId,
      onBehalfOfUserId,
    };
  }
  if (c.kind === 'pat') {
    // A session token that names no service account (My Kortix) is still an agent.
    const { actingTokenBinding } = await import('../iam/actor');
    const { binding } = await actingTokenBinding(actor);
    return { userId: actor.userId, sessionId: binding?.sessionId ?? null, onBehalfOfUserId };
  }
  return { userId: actor.userId };
}
