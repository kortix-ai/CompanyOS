import { expect, test } from 'bun:test';

import { drawerRow } from './menu-recipe';

test('clickable drawer rows inherit the themed cursor and keep disabled controls inert', () => {
  const classes = drawerRow('sm', 'default').split(' ');
  // Any cursor utility beats the theme.css base rule that gives clickable elements the pointer.
  expect(classes.filter((cls) => cls.startsWith('cursor-'))).toEqual([]);
  expect(classes).toContain('disabled:pointer-events-none');
  expect(classes).toContain('aria-disabled:pointer-events-none');
});
