import { expect, test } from 'bun:test';

import { drawerRow } from './menu-recipe';

test('clickable drawer rows inherit the themed cursor and keep disabled controls inert', () => {
  const classes = new Set(drawerRow('sm', 'default').split(' '));
  expect(classes.has('cursor-default')).toBe(false);
  expect(classes.has('disabled:pointer-events-none')).toBe(true);
  expect(classes.has('aria-disabled:pointer-events-none')).toBe(true);
});
