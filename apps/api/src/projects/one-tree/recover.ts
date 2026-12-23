/**
 * The switches to one tree whose process stopped (intent.ts): undone when
 * the flag was never stored, finished when it was. The job `one-tree-switch`
 * runs the tick (worker/jobs/one-tree-switch.ts).
 */
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { logger } from '../../lib/logger';
import { loadProjectRow } from '../lib/project-access';
import { endSwitch, keepSwitch, releaseSwitch, stoppedSwitches, type Switch } from './intent';
import { settleLateEdits } from './settle';
import { undoSwitch } from './undo';

const SWITCHES_PER_TICK = 5;

/** One tick: each stopped switch, one after another. One that fails is tried again later, and stops no other. */
export async function runOneTreeSwitchTick(): Promise<void> {
  for await (const s of stoppedSwitches(SWITCHES_PER_TICK)) {
    const stop = keepSwitch(s);
    try {
      if (s.phase === 'switching') await undoSwitch(s);
      else await finishSwitch(s);
      logger.info(`[one-tree] project ${s.projectId}: a switch that stopped was ${s.phase === 'switching' ? 'undone' : 'finished'}`);
    } catch (err) {
      await gaveUp(s, err);
    } finally {
      stop();
    }
  }
}

/** The boxes may still mount `/Project`, when the process stopped before the effects of the flag: they run first. */
async function finishSwitch(s: Switch): Promise<void> {
  const project = await loadProjectRow(s.projectId);
  if (project && resolveFeatureFlag(project.metadata, 'config_one_tree')) {
    const { runFeatureFlagToggleEffects } = await import('../../feature-flags/toggle-effects');
    await runFeatureFlagToggleEffects({ key: 'config_one_tree', projectId: s.projectId, accountId: project.accountId, metadata: project.metadata });
  }
  await settleLateEdits(s);
  await endSwitch(s);
}

/** Log the failure, and leave the switch to a later tick. */
export async function gaveUp(s: Switch, err: unknown): Promise<void> {
  const what = s.phase === 'switching' ? 'taking its files back failed' : `reading the late edits failed; the backup keeps them`;
  logger.error(`[one-tree] project ${s.projectId}: a switch stopped and ${what}; the job tries again`, { attempts: s.attempts + 1, error: err instanceof Error ? err.name : typeof err, code: (err as { code?: unknown } | null)?.code ?? null });
  await releaseSwitch(s).catch(() => undefined);
}
