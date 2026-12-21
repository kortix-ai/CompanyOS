import { expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

mock.module('../loading', () => ({ default: () => 'project mark' }));

const { default: List } = await import('./loading');
const { default: Detail } = await import('./(detail)/loading');
const { default: Inner } = await import('./(detail)/[sessionId]/loading');

test('the session list paints the project fallback', () => {
  expect(renderToStaticMarkup(<List />)).toBe('project mark');
});

test('a session draws nothing in either boundary: the (detail) layout mounts its view (KRTX-5860)', () => {
  expect(renderToStaticMarkup(<Detail />)).toBe('');
  expect(renderToStaticMarkup(<Inner />)).toBe('');
});
