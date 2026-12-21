import { expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

let sessionId: string | undefined;
mock.module('next/navigation', () => ({ useParams: () => ({ id: 'workspace-a', sessionId }) }));
mock.module('@kortix/sdk', () => ({ isSessionFresh: (id: string) => id !== 'saved' }));
mock.module('@kortix/sdk/react', () => ({
  readStartStash: (id: string) => id === 'prompt' ? { agent: 'writer' } : null,
}));
const state = { previewBySession: { prompt: 'Draft a note' } };
mock.module('@kortix/ui/composer', () => ({
  useFirstPromptPreviewStore: (select: (s: typeof state) => unknown) => select(state),
}));
mock.module('@kortix/ui/workspace', () => ({
  InstantSessionShell: ({ boundAgentName }: { boundAgentName: string }) => `bubble:${boundAgentName}`,
  SavedSessionSkeleton: ({ projectId, sessionId }: { projectId: string; sessionId: string }) =>
    `skeleton:${projectId}:${sessionId}`,
}));
mock.module('../loading', () => ({ default: () => 'project mark' }));

const { default: List } = await import('./loading');
const { default: Detail } = await import('./(detail)/loading');
const { default: Inner } = await import('./(detail)/[sessionId]/loading');

test('list uses only the project fallback, even with stale session params', () => {
  sessionId = 'saved';
  expect(renderToStaticMarkup(<List />)).toBe('project mark');
});

for (const [id, frame] of Object.entries({
  prompt: 'bubble:writer',
  empty: 'project mark',
  saved: 'skeleton:workspace-a:saved',
})) {
  test(`${id}: the fallback above the async layout matches its first inner frame`, () => {
    sessionId = id;
    expect(renderToStaticMarkup(<Detail />)).toBe(frame);
    expect(renderToStaticMarkup(<Inner />)).toBe(frame);
  });
}
