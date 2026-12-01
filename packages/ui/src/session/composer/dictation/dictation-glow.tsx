'use client';

import { memo } from 'react';
import { VoiceBeam } from 'voice-glow';

import { useIsDark } from '../../../hooks/use-is-dark';
import { useReducedMotion } from '../../../lib/reduced-motion';
import { cn } from '../../../lib/utils';

/** Seven lobes, centre first then pairs outward: light greys on dark, mid greys on light. */
const GREYS_DARK = ['#ffffff', '#d4d4d4', '#bdbdbd', '#a3a3a3', '#cfcfcf', '#8f8f8f', '#e5e5e5'];
const GREYS_LIGHT = ['#737373', '#8f8f8f', '#a3a3a3', '#b5b5b5', '#9a9a9a', '#c2c2c2', '#ababab'];
const BAND_DARK = { core: '#ffffff', above: '#d4d4d4', mid: '#a3a3a3', below: '#737373' };
const BAND_LIGHT = { core: '#8a8a8a', above: '#a3a3a3', mid: '#b5b5b5', below: '#c4c4c4' };
/**
 * Grey on a light card reads as shadow, not light: on light the glow stays
 * low and faint so the bars keep their contrast.
 */
const LIGHT_TUNING = { reach: 1.1, innerOpacity: 0.45, bloomOpacity: 0.35, bandStrength: 0.8 };
/** On dark, sustained speech otherwise blooms into a bright patch over half the card. */
const DARK_TUNING = { reach: 1.2, innerOpacity: 0.6, bloomOpacity: 0.5 };

/**
 * The composer card's voice glow: light that rises from the card's bottom
 * edge with the speaker's level while a dictation take runs (`voice-glow`).
 * It fills the card behind its content, takes no pointer events, and runs no
 * animation frame while `active` is false. Reduced motion draws nothing.
 */
// Memoized: the meter re-renders the card every 60 ms, and VoiceBeam rebuilds its stylesheet on render.
export const DictationGlow = memo(function DictationGlow({
  active,
  level,
  radiusClassName,
}: {
  active: boolean;
  /** The microphone level now, 0..1. Sampled once per frame, no re-render. */
  level: () => number;
  /** The card's own corner class, so the glow's edge stroke follows it. */
  radiusClassName: string;
}) {
  const dark = useIsDark();
  const reduceMotion = useReducedMotion();
  if (reduceMotion) return null;
  return (
    <VoiceBeam
      aria-hidden
      active={active}
      level={level}
      theme={dark ? 'dark' : 'light'}
      // Grey light only: the product is black and white plus one accent. The
      // light theme ships its own candy palette over any variant, so the
      // greys are set per slot (the library takes hex, not CSS variables).
      colorVariant="mono"
      staticColors
      colors={dark ? GREYS_DARK : GREYS_LIGHT}
      bandColors={dark ? BAND_DARK : BAND_LIGHT}
      {...(dark ? DARK_TUNING : LIGHT_TUNING)}
      // Behind the card's content (`z-[1]`), above its background.
      style={{ position: 'absolute', inset: 0, zIndex: 0, pointerEvents: 'none' }}
    >
      <div className={cn('size-full', radiusClassName)} />
    </VoiceBeam>
  );
});
