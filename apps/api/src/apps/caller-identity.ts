/**
 * Who a Kortix credential names to an App.
 *
 * One rule for every place Kortix tells an App who is calling: the sign-in
 * token (`POST /apps/:appId/token`, `/_kortix/token`), the viewer endpoint
 * (`/_kortix/viewer`), the signed header on a proxied request and on an App
 * connector action (./action-caller.ts).
 *
 * An agent is a principal of its own, like a person. It is never named as the
 * person it works for: an App admits it, or not, by the access the agent holds
 * itself, and an agent that lacks it requests it.
 *
 *   - A person's own credential (browser, PAT): the person.
 *   - An agent session or an agent key: the AGENT (`sub` = its service
 *     account), with `on_behalf_of` = the person the session acts for, when
 *     there is one. That person is a record of who asked, never authority.
 *   - My Kortix (a session agent with no service account of its own): the
 *     person it belongs to, marked as an agent, when that person may open the
 *     App; otherwise its session. My Kortix is that person's own assistant.
 *   - A direct service-account bearer (a bot): that service account, marked as
 *     a machine like an agent.
 *
 * Kortix still decides whether the call gets in at all: the App gate judges
 * the credential. This module only decides what the App is told.
 */
import type { Actor } from '../iam/actor';
import { appAccessibleToUser } from './access';
import type { TokenSubject } from './tokens';
import { resolveAppViewerIdentity } from './viewer';

/** The agent behind a call. */
export interface AppCallerAgent {
  /** The agent's service account. Null for My Kortix, which has none. */
  serviceAccountId: string | null;
  /** The agent's name in the workspace (`agents.<name>`). Null when unknown. */
  name: string | null;
  /** The session the call came from. Null for an agent key. */
  sessionId: string | null;
  /** The person the session acts for: who asked. A record, never authority. */
  onBehalfOfUserId?: string | null;
}

export interface AppCaller {
  /** The id the App sees as the caller (`sub`, `userId`). */
  subjectUserId: string;
  /** The person whose profile the App is told, or null when the caller is an agent. */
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
  /**
   * The agent the session runs now (its grant's `agent`). An agent switch
   * rewrites the grant, never the token's service account (Strix review 7):
   * when the two differ, the running agent is named.
   */
  runningAgent?: string | null;
}

/**
 * Pure: who the credential names. `agentName` is the service account's agent
 * name, when it has one.
 */
export function decideAppCaller(credential: AppCallerCredential, agentName: string | null = null): AppCaller {
  // A direct service-account bearer (a workspace bot) is a machine, never a
  // person: it is named with the agent marker, so `humanOnly` refuses it.
  if (credential.serviceAccount) {
    return {
      subjectUserId: credential.userId,
      personUserId: null,
      agent: { serviceAccountId: credential.userId, name: null, sessionId: null, onBehalfOfUserId: null },
    };
  }
  const serviceAccountId = credential.serviceAccountId ?? null;
  const sessionId = credential.sessionId ?? null;
  if (!serviceAccountId && !sessionId) {
    return { subjectUserId: credential.userId, personUserId: credential.userId, agent: null };
  }
  const onBehalfOfUserId = credential.onBehalfOfUserId ?? null;
  const agent: AppCallerAgent = { serviceAccountId, name: serviceAccountId ? agentName : null, sessionId, onBehalfOfUserId };
  // A named agent is its own principal.
  if (serviceAccountId) return { subjectUserId: serviceAccountId, personUserId: null, agent };
  // My Kortix: its person, or its session when it acts for nobody. Never the
  // token user: on an unattended run that user is only an owner stand-in.
  if (onBehalfOfUserId) return { subjectUserId: onBehalfOfUserId, personUserId: onBehalfOfUserId, agent };
  return { subjectUserId: `session:${sessionId}`, personUserId: null, agent };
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
  /** The project's active service account of agent `agentName`, or null. */
  agentAccountOf(accountId: string, projectId: string, agentName: string): Promise<string | null>;
  personMayOpenApp(app: AppCallerApp, userId: string): Promise<boolean>;
  /**
   * Who session `sessionId` reads as for its person `userId` (iam/authorize.ts
   * `readerOf`): that person, or the guest of a chain a guest reached (AD88).
   */
  sessionReader(app: AppCallerApp, userId: string, sessionId: string): Promise<{ userId: string; guest: boolean }>;
}

const DEFAULT_DEPENDENCIES: AppCallerDependencies = {
  // Loaded on use: the App gate's hot path, and every hand-written module mock
  // of it, does not need the service-account repository.
  agentNameOf: async (accountId, serviceAccountId) => {
    const { getServiceAccount } = await import('../repositories/service-accounts');
    return (await getServiceAccount(accountId, serviceAccountId))?.agentName ?? null;
  },
  agentAccountOf: async (accountId, projectId, agentName) => {
    const { activeAgentServiceAccountId } = await import('../repositories/service-accounts');
    return activeAgentServiceAccountId({ accountId, projectId, agentName });
  },
  personMayOpenApp: (app, userId) => appAccessibleToUser(app, userId),
  sessionReader: async (app, userId, sessionId) => {
    const { readerOf } = await import('../iam/authorize');
    return readerOf({ userId, accountId: app.accountId, projectId: app.projectId, bound: sessionId });
  },
};

/**
 * Who `credential` names to `app`. My Kortix names its person only when that
 * person may open the App; otherwise its session is named.
 */
export async function resolveAppCaller(
  app: AppCallerApp,
  credential: AppCallerCredential,
  overrides: Partial<AppCallerDependencies> = {},
): Promise<AppCaller> {
  const deps = { ...DEFAULT_DEPENDENCIES, ...overrides };
  let agentName = credential.serviceAccountId && !credential.serviceAccount
    ? await deps.agentNameOf(app.accountId, credential.serviceAccountId).catch(() => null)
    : null;
  // A session switched to another agent: the agent it runs is named, by its
  // own service account, or by its session when it has none (Strix review 7).
  const running = credential.runningAgent ?? null;
  if (credential.serviceAccountId && !credential.serviceAccount && running && running !== agentName) {
    const serviceAccountId = await deps.agentAccountOf(app.accountId, app.projectId, running).catch(() => null);
    credential = { ...credential, serviceAccountId };
    agentName = serviceAccountId ? running : null;
  }
  const caller = decideAppCaller(credential, agentName);
  if (!caller.agent || !caller.personUserId) return caller;
  // AD88 (Strix review 15): a session a guest reached names its guest, while that guest may open the App, and else
  // its session; never the person who started it. A failed read names the session.
  if (caller.agent.sessionId) {
    const reader = await deps.sessionReader(app, caller.personUserId, caller.agent.sessionId).catch(() => null);
    if (!reader || (reader.guest && reader.userId !== caller.personUserId)) {
      const guest = reader && (await deps.personMayOpenApp(app, reader.userId).catch(() => false)) ? reader.userId : null;
      return decideAppCaller({ ...credential, onBehalfOfUserId: guest }, agentName);
    }
  }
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
      runningAgent: c.serviceAccountKey ? null : (c.agentGrant?.agent ?? null),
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
