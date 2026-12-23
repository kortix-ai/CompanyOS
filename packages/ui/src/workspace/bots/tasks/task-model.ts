import type { BotTaskStatus } from '@kortix/sdk';

/**
 * The pure rules the Agent chat keeps from Bot tasks (flag `kortix_v2_ux`):
 * the tone of a task's status glyph, the modifier key label and the "Remind
 * me" presets. No React, no I/O: `task-model.test.ts` reads them directly.
 */

/** The tones of `STATUS_TEXT` (`@kortix/ui/status`). */
export type TaskTone = 'success' | 'warning' | 'destructive' | 'info' | 'neutral';

/** The tone of a status: its glyph and its status word. Color only means state. */
export function statusTone(status: BotTaskStatus): TaskTone {
  switch (status) {
    case 'needs_you':
      return 'warning';
    case 'ready_for_review':
      return 'success';
    case 'working':
      return 'info';
    case 'failed':
      return 'destructive';
    default:
      return 'neutral';
  }
}

/** The modifier key's label: ⌘ on Apple platforms, Ctrl elsewhere. */
export const MOD_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/** A "Remind me" preset of a message's ⋯ menu. */
export interface RemindPreset {
  id: 'hour' | 'later' | 'tomorrow';
  /** When it fires. */
  at: Date;
}

/** "Later today" fires at this local hour, and is hidden from this hour minus two. */
const LATER_TODAY_HOUR = 19;
const TOMORROW_HOUR = 9;

/**
 * The presets at `now`, in local time: In 1 hour; Later today at 7:00 PM
 * (hidden from 5:00 PM on, when it is less than two hours away); Tomorrow at
 * 9:00 AM. Each carries its absolute time, which the menu shows on the right.
 */
export function remindPresets(now: Date): RemindPreset[] {
  const hour = new Date(now.getTime() + 60 * 60_000);
  const later = new Date(now);
  later.setHours(LATER_TODAY_HOUR, 0, 0, 0);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(TOMORROW_HOUR, 0, 0, 0);
  const presets: RemindPreset[] = [{ id: 'hour', at: hour }];
  if (now.getHours() < LATER_TODAY_HOUR - 2) presets.push({ id: 'later', at: later });
  presets.push({ id: 'tomorrow', at: tomorrow });
  return presets;
}
