// The agents a person may use, for shared Drives (`shared_drives`): a Drive
// added to one of them reaches the person. Who may use an agent is IAM
// (`filterAccessibleObjects`, closed by default).

import { eq } from 'drizzle-orm';
import type { Actor } from '../iam/actor';
import { filterAccessibleObjects } from '../iam/authorize';
import { logger } from '../lib/logger';
import { grantsByAgent, loadProjectAgents } from '../projects/surface';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';

/**
 * The project's enabled agents. An unreadable
 * manifest lists none (fails closed: no shared Drive reaches anyone).
 */
export async function projectDriveAgents(projectId: string): Promise<string[]> {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return [];
  try {
    const { specs } = await loadProjectAgents(row, { rethrowReadErrors: true });
    return specs.filter((s) => s.enabled).map((s) => s.name);
  } catch (err) {
    logger.warn('[drives] agent manifest unreadable; no shared Drive reaches a person through an agent', {
      projectId,
      error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
    });
    return [];
  }
}

/**
 * The project's enabled primary agents (`primary: true`, "Show in sidebar"):
 * the agents that have their own folder (Bots, `kortix_v2_ux`). The roster is
 * kept per manifest commit (`memoByCommit`): a mount plan reads it on every
 * boot and every mount pass. An unreadable manifest lists none (fails closed:
 * no agent folder mounts or reaches anyone).
 */
export async function projectPrimaryAgents(projectId: string): Promise<Set<string>> {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return new Set();
  try {
    const { specs } = await loadProjectAgents(row, { rethrowReadErrors: true, memoByCommit: true });
    return new Set(specs.filter((s) => s.enabled && s.primary).map((s) => s.name));
  } catch (err) {
    logger.warn('[drives] agent manifest unreadable; no agent folder mounts', {
      projectId,
      error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
    });
    return new Set();
  }
}

/**
 * The project's agents `actor` may use. `person` (decision AD83, `path_access`
 * on: a person reads what each agent they may use reads): only a person's (a
 * JWT or a personal token; a service-account or agent key acts as its own
 * agent and uses none), and only the agents whose own rules read Files with
 * no person behind them ({@link agentsReadingFiles}).
 */
export async function usableDriveAgents(actor: Actor | null, projectId: string, opts: { person?: boolean } = {}): Promise<string[]> {
  if (!actor) return [];
  if (opts.person && actor.credential.kind !== 'jwt' && actor.credential.kind !== 'pat') return [];
  const agents = await projectDriveAgents(projectId);
  const usable = await filterAccessibleObjects(actor, projectId, 'agent', agents);
  return opts.person ? agentsReadingFiles(projectId, usable) : usable;
}

/**
 * Of `names`, the agents whose rules (their list, their rule set, the
 * workspace's rules) run a Files read with no one to approve
 * (iam/agent-rules-ahead.ts: Ask and Block both read nothing). An unreadable
 * manifest lists none (fails closed).
 */
async function agentsReadingFiles(projectId: string, names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return [];
  let grants: ReturnType<typeof grantsByAgent>;
  try {
    grants = grantsByAgent(await loadProjectAgents(row, { rethrowReadErrors: true }));
  } catch (err) {
    logger.warn('[drives] agent manifest unreadable; nothing is read through an agent', {
      projectId,
      error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
    });
    return [];
  }
  const { DRIVE_FILE_READ, agentOperationRunsAhead } = await import('../iam/agent-rules-ahead');
  const runs = await Promise.all(
    names.map((name) => {
      const grant = grants.get(name);
      return grant ? agentOperationRunsAhead({ projectId, sessionId: null, grant, operation: DRIVE_FILE_READ, agentName: name }) : Promise.resolve(false);
    }),
  );
  return names.filter((_, i) => runs[i]);
}
