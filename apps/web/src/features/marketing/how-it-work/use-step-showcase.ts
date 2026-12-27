'use client';

import { useEffect, useRef, useState } from 'react';

/** Start the CLI movie when the showcase scrolls into view. */
export function useStepShowcaseStart(start: () => void) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          io.disconnect();
          start();
        }
      },
      { threshold: 0.35 },
    );
    io.observe(el);
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return rootRef;
}

/**
 * Reveal once, cycle only while on screen.
 *
 * `drawn` LATCHES so the panel builds itself a single time. `visible` does not,
 * because the cycle is an interval, and an interval still firing for a panel
 * nobody is looking at is a timer leak with a repaint attached to it.
 */
export function usePanelActivity() {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        setVisible(entry.isIntersecting);
        if (entry.isIntersecting) setDrawn(true);
      },
      { threshold: 0.3 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return { ref, visible, drawn };
}
