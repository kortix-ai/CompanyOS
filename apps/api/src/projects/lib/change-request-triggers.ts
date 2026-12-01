/**
 * A merged change request is an event (`change_request.merged`, one per
 * request however often the merge hook is retried). The router matches it to
 * every enabled `type: change_request` trigger, runtime rows and kortix.yaml
 * entries alike (projects/events/router.ts); the runs fire from the handler-run
 * queue. The merge route calls this after the merge is durable; it never
 * fails the merge.
 */
import { logger } from '../../lib/logger';
import { emit } from '../events/emit';
import { changeRequestMergedEvent } from '../events/producers';
import type { MergedChangeRequest } from './runtime-triggers';
import type { ProjectRow } from './serializers';

/** Emit one event per merged request. Returns the handler runs queued. Never throws. */
export async function emitChangeRequestsMerged(project: ProjectRow, merged: readonly MergedChangeRequest[]): Promise<number> {
  if (merged.length === 0) return 0;
  try {
    const emitted = await emit(project.projectId, merged.map((cr) => ({ event: changeRequestMergedEvent(cr) })));
    return emitted.reduce((count, item) => count + (item.event.deduped ? 0 : item.runs.filter((run) => run.status === 'queued').length), 0);
  } catch (error) {
    logger.warn('[triggers] change request event failed', {
      projectId: project.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}
