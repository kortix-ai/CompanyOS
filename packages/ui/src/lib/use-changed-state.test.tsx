import { afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const win = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: win, document: win.document });

const { useChangedState } = await import('./use-changed-state');

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

/**
 * Renders a component that sets `value` from a layout effect on every commit
 * of `round`, as a ref callback or a re-run layout effect does, and counts
 * its renders.
 */
function mount() {
  let renders = 0;
  let setRound: (round: number) => void = () => {};
  const values = [false, true, true, true];
  function Probe() {
    const [round, nextRound] = React.useState(0);
    setRound = nextRound;
    const [, set] = useChangedState(false);
    renders += 1;
    useLayoutEffect(() => {
      set(values[round] ?? true);
    }, [round, set]);
    return null;
  }
  const container = document.createElement('div');
  root = createRoot(container);
  const created = root;
  act(() => created.render(<Probe />));
  return { renders: () => renders, round: (n: number) => act(() => setRound(n)) };
}

describe('useChangedState', () => {
  test('renders for a change, and not again for the same value set while React commits', () => {
    const probe = mount();
    expect(probe.renders()).toBe(1);
    // The value changes: one render for the round, one for the value.
    probe.round(1);
    expect(probe.renders()).toBe(3);
    // The same value again, right after the change: only the round renders.
    probe.round(2);
    expect(probe.renders()).toBe(4);
    probe.round(3);
    expect(probe.renders()).toBe(5);
  });
});
