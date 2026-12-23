import { describe, expect, test } from 'bun:test';

import { remindPresets, statusTone } from './task-model';

describe('status tone', () => {
  test('color only for live and attention states', () => {
    expect(statusTone('needs_you')).toBe('warning');
    expect(statusTone('ready_for_review')).toBe('success');
    expect(statusTone('working')).toBe('info');
    expect(statusTone('failed')).toBe('destructive');
    expect(statusTone('scheduled')).toBe('neutral');
    expect(statusTone('done')).toBe('neutral');
  });
});

describe('remind me presets', () => {
  test('at 4 PM: in 1 hour, later today at 7 PM, tomorrow at 9 AM', () => {
    const now = new Date(2026, 11, 11, 16, 3, 0);
    const presets = remindPresets(now);
    expect(presets.map((preset) => preset.id)).toEqual(['hour', 'later', 'tomorrow']);
    expect(presets[0]!.at.getTime() - now.getTime()).toBe(60 * 60_000);
    expect([presets[1]!.at.getHours(), presets[1]!.at.getMinutes(), presets[1]!.at.getDate()]).toEqual([19, 0, 11]);
    expect([presets[2]!.at.getHours(), presets[2]!.at.getDate()]).toEqual([9, 12]);
  });

  test('from 5 PM "Later today" is hidden', () => {
    expect(remindPresets(new Date(2026, 11, 11, 17, 0, 0)).map((preset) => preset.id)).toEqual(['hour', 'tomorrow']);
  });

  test('tomorrow crosses a month end', () => {
    const tomorrow = remindPresets(new Date(2026, 11, 31, 10, 0, 0)).at(-1)!.at;
    expect([tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate()]).toEqual([2027, 0, 1]);
  });
});
