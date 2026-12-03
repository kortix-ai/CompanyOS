/**
 * The "Delete sessions" action of the EU data boundary's `sandbox` blocker.
 *
 * A session whose sandbox sits outside the EU blocks the switch until it is
 * deleted (data-boundary.ts, `foreignSessionSandboxes`). A workspace with many
 * old sessions should not delete them one by one, so this deletes every one of
 * them through the normal session delete (`deleteSession`): the sandbox goes,
 * running work stops, and the session stays in Recently deleted, restorable for 30
 * days. A restore boots a fresh sandbox, in the EU once the switch is on.
 *
 * The caller passed the switch's gate (account.write and a person's
 * credential). A session is deleted only when the caller may delete it on its
 * own: its owner, or a manager of its workspace (`project.members.manage`),
 * the rule of `DELETE /sessions/:id`.
 */
import { projectSessions } from '@kortix/db';
import { inArray } from 'drizzle-orm';

import type { Actor } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { db } from '../shared/db';
import { foreignSessionSandboxes } from './data-boundary';

/** One request deletes at most this many sessions; the blocker offers the rest again. */
export const DATA_BOUNDARY_DELETE_LIMIT = 200;
/** Deletes run a few at a time: each is a handful of writes, and the provider removal runs on its own. */
const CONCURRENCY = 4;

export interface DataBoundaryDeleteOutcome {
  /** The ids of the deleted sessions. */
  deleted: string[];
  /** Sessions the caller may not delete. */
  notAllowed: number;
  /** Sessions whose delete failed; a retry may delete them. */
  failed: number;
}

export async function deleteDataBoundarySessions(actor: Actor, accountId: string): Promise<DataBoundaryDeleteOutcome> {
  const boxes = (await foreignSessionSandboxes(accountId)).slice(0, DATA_BOUNDARY_DELETE_LIMIT);
  const outcome: DataBoundaryDeleteOutcome = { deleted: [], notAllowed: 0, failed: 0 };
  if (!boxes.length) return outcome;

  const owners = new Map(
    (
      await db
        .select({ sessionId: projectSessions.sessionId, createdBy: projectSessions.createdBy })
        .from(projectSessions)
        .where(inArray(projectSessions.sessionId, boxes.map((box) => box.sessionId)))
    ).map((row) => [row.sessionId, row.createdBy]),
  );
  const managed = new Map<string, Promise<boolean>>();
  const managesProject = (projectId: string) => {
    let decision = managed.get(projectId);
    if (!decision) {
      decision = authorize(actor, 'project.members.manage', { type: 'project', id: projectId }).then((d) => d.allowed);
      managed.set(projectId, decision);
    }
    return decision;
  };

  // Loaded here: the session lifecycle pulls a large import graph that this
  // file's importers (the boundary checks on every guarded route) never need.
  const { deleteSession } = await import('../projects/surface');

  const deleteOne = async (box: (typeof boxes)[number]) => {
    if (!owners.has(box.sessionId)) {
      outcome.failed += 1;
      return;
    }
    if (owners.get(box.sessionId) !== actor.userId && !(await managesProject(box.projectId))) {
      outcome.notAllowed += 1;
      return;
    }
    const result = await deleteSession({
      projectId: box.projectId,
      sessionId: box.sessionId,
      accountId,
      userId: actor.userId,
    }).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error), status: 500 }));
    if ('error' in result) outcome.failed += 1;
    else outcome.deleted.push(box.sessionId);
  };

  for (let start = 0; start < boxes.length; start += CONCURRENCY) {
    await Promise.all(boxes.slice(start, start + CONCURRENCY).map(deleteOne));
  }
  return outcome;
}
