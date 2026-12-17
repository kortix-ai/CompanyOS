/**
 * The Apps of a channel: live Apps of the project with a deployment made from
 * a thread of that channel (`app_deployments.source_session_id` →
 * `project_sessions.space_id`). Derived, nothing stored. An App never
 * deployed from a thread is in no channel.
 */
import { appDeployments, apps, projectSessions } from '@kortix/db';
import { and, desc, eq, exists, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { appsListingSessionAgent, appsOpenableByUser, filterAppsVisibleToUser, guestMayReachApp, personSessionMayReachApp, sessionAgentServiceAccount, sessionGuestOf } from './access';
import { actingAgentOf } from '../iam/acting-writer';
import type { Actor } from '../iam/actor';
import { agentMayOpenApp } from '../iam/agent-scope';

type AppRow = typeof apps.$inferSelect;

/**
 * The rows the caller may see AND open, and the openable set `appsJson`
 * takes. The project Apps list and a channel's Apps both filter through it:
 * no card that is listed and then refuses to open.
 */
/** Who reads an App: a user id, or the request's user with its actor (a session token's limits come with the actor). */
export type AppViewer = string | { userId: string; actor?: Actor | null };

/**
 * The rows `viewer` reaches under the guest lines (AD88, Strix reviews 10, 13
 * and 15): every row, unless a session a guest reached asks, a session token
 * that acts as its person included. The App list, a channel's Apps and the
 * `uses` / `used_by` links of each App (links.ts) all filter through it.
 */
export async function guestReachableApps<T extends Parameters<typeof personSessionMayReachApp>[0]>(rows: T[], viewer: AppViewer): Promise<T[]> {
  if (typeof viewer === 'string' || !viewer.actor || !rows[0]) return rows;
  const agent = actingAgentOf(viewer.actor);
  const guest = await sessionGuestOf(viewer.actor, rows[0], agent ? (agent.grant?.agent ?? { serviceAccountId: agent.serviceAccountId }) : null);
  if (!guest) return rows;
  if (agent) return rows.filter((row) => guestMayReachApp(row.accessMode, guest));
  const reaches = await Promise.all(rows.map((row) => personSessionMayReachApp(row, guest)));
  return rows.filter((_, i) => reaches[i]);
}

export async function accessibleApps(rows: AppRow[], viewer: AppViewer) {
  // An agent acting as itself sees and opens by its own access: the Apps its
  // `apps` grant names, and what the policy gives its service account.
  const agent = typeof viewer === 'string' ? null : actingAgentOf(viewer.actor);
  const acting = agent ? { type: 'service_account', id: agent.serviceAccountId } : null;
  // An agent sees by its own identity only while the token's service account is the agent the session runs: a session
  // switched to another agent keeps its token's account (Strix review 11, as the App gate). The rows are of one project.
  const runs = !agent?.grant || !rows[0] || (await sessionAgentServiceAccount(rows[0], agent.grant.agent, acting!)) !== null;
  const userId = typeof viewer === 'string' ? viewer : agent ? (runs ? agent.serviceAccountId : null) : viewer.userId;
  const reachable = await guestReachableApps(rows, viewer);
  const openable = userId ? await appsOpenableByUser(await filterAppsVisibleToUser(reachable, userId), userId) : new Set<string>();
  if (agent?.grant) {
    for (const row of reachable) if (agentMayOpenApp(agent.grant, row.slug)) openable.add(row.appId);
    // AD90: a restricted App whose allow-list names the agent the session runs, as one App read shows it.
    for (const appId of await appsListingSessionAgent(reachable, agent.grant, acting!)) openable.add(appId);
  }
  return { rows: reachable.filter((row) => openable.has(row.appId)), openable };
}

/**
 * The channel's Apps the caller may open, newest first. `viewer` carries the request's actor: a session token a
 * guest reached lists only what the App gate opens for it (AD88, Strix review 14), as {@link accessibleApps} reads it.
 */
export async function spaceApps(projectId: string, spaceId: string, viewer: { userId: string; actor: Actor | null }) {
  const fromSpace = db
    .select({ one: sql`1` })
    .from(appDeployments)
    .innerJoin(projectSessions, eq(projectSessions.sessionId, appDeployments.sourceSessionId))
    .where(and(eq(appDeployments.appId, apps.appId), eq(projectSessions.spaceId, spaceId)));
  const rows = await db
    .select()
    .from(apps)
    .where(and(eq(apps.projectId, projectId), isNull(apps.deletedAt), exists(fromSpace)))
    .orderBy(desc(apps.createdAt));
  return accessibleApps(rows, viewer);
}
