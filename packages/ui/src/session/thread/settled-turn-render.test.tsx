/**
 * KRTX-5806: a settled turn renders its body once when it mounts.
 *
 * A session switch mounts every turn of the destination transcript. Each
 * turn's elapsed-status clock ran its first tick in a mount effect and stored a
 * new state object even for a settled turn, so React rendered every turn body
 * a second time, inside the switch's commit, before the switch could paint. A
 * settled turn's clock never moves, so its mount must not render it again.
 *
 * `SessionTurnMeta` is a child the turn body renders with fresh props, so it
 * renders exactly when the turn body does: it counts the body's renders.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { sessionLogOfV1Rows, sessionLogTurns } from '@kortix/sdk';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.getComputedStyle = win.getComputedStyle.bind(win);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}

let bodyRenders = 0;
// Held before the mock: bun swaps the module's exports in place.
const { SessionTurnMeta: RealMeta } = await import('./session-turn-meta');
mock.module('./session-turn-meta', () => ({
  SessionTurnMeta: (props: ComponentProps<typeof RealMeta>) => {
    bodyRenders++;
    return createElement(RealMeta, props);
  },
}));
const { SessionTurn } = await import('./transcript');

function settledTurn() {
  const [turn] = sessionLogTurns(
    sessionLogOfV1Rows(
      's',
      'rs',
      [
        { info: { id: 'u0', role: 'user', time: { created: 1 } }, parts: [{ id: 't0', type: 'text', text: 'Explain the plan.' }] },
        {
          info: { id: 'a0', role: 'assistant', parentID: 'u0', time: { created: 2, completed: 3 }, finish: 'stop' },
          parts: [{ id: 't1', type: 'text', text: '## Plan\n\n- first\n- second\n\n```ts\nconst x = 1;\n```' }],
        },
      ] as never[],
    ).threads[0]!,
  );
  return turn!;
}

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe('a settled turn (KRTX-5806)', () => {
  test('renders its body once on mount: its status clock schedules no second render', () => {
    bodyRenders = 0;
    const container = document.createElement('div') as unknown as Element;
    act(() => {
      root = createRoot(container);
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <SessionTurn
            turn={settledTurn()}
            turnOutcome={{}}
            isLast
            ownsPlan={false}
            sessionId="s"
            sessionStatus={undefined}
            permissions={[]}
            questions={[]}
            sessionWorking={false}
            isWorkingTurn={false}
            suppressBusyIndicator={false}
            awaitingUser={false}
            pending={false}
            isFirstTurn
            onPermissionReply={() => Promise.resolve()}
            onRewind={() => undefined}
            rewindDisabled={false}
          />
        </QueryClientProvider>,
      );
    });
    expect((container as unknown as HTMLElement).textContent).toContain('Plan');
    expect(bodyRenders).toBe(1);
  });
});
