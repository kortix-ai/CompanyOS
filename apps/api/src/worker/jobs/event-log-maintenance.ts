// The leader's event-log maintenance (events/log.ts): weekly partitions 8 weeks
// ahead, and source keys past their 30-day window. Serial, one chain per
// leadership term (shared/leader-timer.ts).
import { logger } from '../../lib/logger';
import { ensureEventPartitions, pruneEventKeys } from '../../events/log';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const TICK_MS = 6 * 60 * 60_000;
// A failed tick (a lock timeout behind a long statement) retries soon: 8 weeks of runway means no urgency.
const RETRY_MS = 5 * 60_000;

const worker = leaderTimer(
  async () => {
    try {
      const result = await runWorkerTick('event-log-maintenance', async () => {
        const partitions = await ensureEventPartitions();
        let pruned = 0;
        for (let batch = 0; batch < 20; batch += 1) {
          const n = await pruneEventKeys();
          pruned += n;
          if (n === 0) break;
        }
        return { ...partitions, pruned };
      });
      if (result?.created) logger.info('[event log] created weekly partitions', { created: result.created });
      if (result?.defaultPartitionHasRows) {
        logger.warn('[event log] kortix.workspace_events_default holds rows: a week had no partition');
      }
      return TICK_MS;
    } catch (error) {
      logger.error('[event log] maintenance tick failed', { error: error instanceof Error ? error.message : String(error) });
      return RETRY_MS;
    }
  },
  { name: 'event-log-maintenance' },
);

export const startEventLogMaintenance = worker.start;
export const stopEventLogMaintenance = worker.stop;
