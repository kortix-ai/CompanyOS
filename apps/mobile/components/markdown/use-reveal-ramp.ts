import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'react-native-reanimated';

import { REVEAL_FADE_MS, revealRamp, type RevealRamp, type RevealStep } from '@/lib/markdown/reveal-fade';

/** Repaint gap while the edge settles and no new words arrive. */
const FADE_TICK_MS = 40;

/**
 * The fading edge of `text` while it streams, or null when nothing fades: the
 * text it mounted with, a finished message, Reduce Motion.
 */
export function useRevealRamp(text: string, streaming: boolean): RevealRamp | null {
  const reduceMotion = useReducedMotion();
  const [, repaint] = useState(0);
  const previous = useRef(text);
  const steps = useRef<RevealStep[]>([]);
  const base = useRef(text.length);
  const now = Date.now();

  if (text !== previous.current) {
    if (!streaming || !text.startsWith(previous.current)) {
      steps.current = [];
      base.current = text.length;
    } else {
      const live = steps.current.filter((step) => now - step.at < REVEAL_FADE_MS);
      if (live.length < steps.current.length) {
        base.current = steps.current[steps.current.length - live.length - 1].length;
      }
      steps.current = [...live, { length: text.length, at: now }];
    }
    previous.current = text;
  }

  const ramp = reduceMotion ? null : revealRamp(steps.current, text.length, base.current, now);
  const fading = ramp !== null;
  useEffect(() => {
    if (!fading) return;
    const timer = setTimeout(() => repaint((n) => n + 1), FADE_TICK_MS);
    return () => clearTimeout(timer);
  });
  return ramp;
}
