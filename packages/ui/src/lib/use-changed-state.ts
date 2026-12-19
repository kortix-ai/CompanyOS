'use client';

import { useCallback, useRef, useState } from 'react';

/**
 * `useState` for a value that is set while React commits: from a layout
 * effect or a ref callback. Its setter takes a value, not an updater, and
 * skips a value that equals the last one.
 *
 * React skips a same-value update only when the component has no pending
 * work, and a component whose state changed keeps that mark until it renders
 * again. Otherwise it schedules a render, and an update scheduled while React
 * commits is a sync-lane update: React then runs every passive effect of that
 * commit before the paint. A kept session view shown again (`<Activity>`)
 * re-runs these effects and callbacks on every switch (KRTX-5864).
 */
export function useChangedState<T>(initial: T): [T, (next: T) => void] {
  const [value, setValue] = useState(initial);
  const last = useRef(initial);
  const set = useCallback((next: T) => {
    if (Object.is(last.current, next)) return;
    last.current = next;
    setValue(next);
  }, []);
  return [value, set];
}
