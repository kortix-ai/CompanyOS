import { expect, test } from 'bun:test';

import { withoutTab, withTab } from './bot-panel-tabs';

const start = { tabs: ['review', 'artifacts', 'tasks'], active: 'review' } as const;

test('opening a tab adds it once, at the end, and shows it', () => {
  const opened = withTab(start, 'files');
  expect(opened).toEqual({ tabs: ['review', 'artifacts', 'tasks', 'files'], active: 'files' });
  expect(withTab(opened, 'artifacts')).toEqual({ tabs: opened.tabs, active: 'artifacts' });
});

test('closing the shown tab shows its neighbour; the last tab stays', () => {
  expect(withoutTab(start, 'review').active).toBe('artifacts');
  expect(withoutTab({ ...start, active: 'tasks' }, 'tasks').active).toBe('artifacts');
  expect(withoutTab(start, 'tasks')).toEqual({ tabs: ['review', 'artifacts'], active: 'review' });
  expect(withoutTab({ tabs: ['review'], active: 'review' }, 'review').tabs).toEqual(['review']);
});
