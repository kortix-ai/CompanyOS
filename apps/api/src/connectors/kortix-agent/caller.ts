/**
 * Whose key ring a call reads and writes. The authenticator is per agent: every
 * agent has its own ring, and no other agent, person or session sees into it,
 * however the connector account is shared.
 *
 * The caller comes from the gateway (./host.ts caller headers), never from the
 * call's arguments:
 *   - a session call is the session's agent: `agent:<name>`. My Kortix is one
 *     agent name for every member but a personal agent, so its ring is also the
 *     person's who started the session: `agent:mykortix:<user id>`;
 *   - a call with no session (a person's own CLI or API call) is that person's
 *     own ring: `person:<user id>`.
 */
import { and, eq } from 'drizzle-orm';
import { projectSessions } from '@kortix/db';
import { canonicalAgentName, isMyKortixAgentName } from '@kortix/shared';
import { db } from '../../shared/db';

export interface CallerRing {
  /** The ring's key in the account state. */
  key: string;
  /** Who owns it, in words an agent reads back. */
  owner: string;
}

/** The call names no session or person this server can place. */
export class UnknownCaller extends Error {}

type SessionLookup = (projectId: string, sessionId: string) => Promise<{ agentName: string; createdBy: string | null } | null>;

const lookupSession: SessionLookup = async (projectId, sessionId) => {
  const [row] = await db
    .select({ agentName: projectSessions.agentName, createdBy: projectSessions.createdBy })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  return row ?? null;
};

let sessionOf: SessionLookup = lookupSession;
/** Tests answer the session lookup; never called in production. */
export function setCallerSessionLookupForTests(fn: SessionLookup | null): void {
  sessionOf = fn ?? lookupSession;
}

export async function callerRing(input: { projectId: string; sessionId: string | null; userId: string | null }): Promise<CallerRing> {
  if (input.sessionId) {
    const session = await sessionOf(input.projectId, input.sessionId);
    if (!session) throw new UnknownCaller('the calling session is not a session of this workspace');
    const agent = canonicalAgentName(session.agentName) || 'default';
    if (isMyKortixAgentName(agent)) {
      if (!session.createdBy) throw new UnknownCaller('this My Kortix session names no person, so it has no key ring');
      return { key: `agent:${agent}:${session.createdBy}`, owner: 'My Kortix of the person who started this session' };
    }
    return { key: `agent:${agent}`, owner: `agent ${agent}` };
  }
  if (input.userId) return { key: `person:${input.userId}`, owner: 'you (a call outside an agent session)' };
  throw new UnknownCaller('a call needs a session or a person to have a key ring');
}
