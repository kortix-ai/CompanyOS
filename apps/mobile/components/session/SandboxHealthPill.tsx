/**
 * Confirmed connection faults stay actionable. Routine sleep, wake and
 * connecting states are silent, matching web's sessionComposerReadiness.
 */

import React, { useEffect, useState } from 'react';
import { Animated, Easing } from 'react-native';
import { useTranslation } from 'react-i18next';
import { WarningCircleIcon as CircleAlert } from '@/lib/icons';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { sessionConnectionLabel } from '@kortix/sdk';
import {
  useElapsedSince,
  useSandboxReachability,
} from '@/hooks/useSandboxReachability';
import { ComposerStatusAction, ComposerStatusPill } from './ComposerStatusPill';

// Resolve Reanimated's `useReducedMotion` once at module load so React Native
// builds honor the system reduced-motion setting while minimal bun test
// harnesses that stub `react-native` without `StyleSheet` still load cleanly.
const useSafeReducedMotion: () => boolean = (() => {
  try {
    const mod = require('react-native-reanimated') as { useReducedMotion?: () => boolean };
    if (typeof mod?.useReducedMotion === 'function') return mod.useReducedMotion;
  } catch {
    // Minimal test stub without react-native-reanimated.
  }
  return () => false;
})();

interface SandboxHealthPillProps {
  /** Optional — opens a detailed health sheet. Hidden when omitted. */
  onHealth?: () => void;
  /** Rendered in this slot while the faulted health pill is hidden: the thread's
   *  "Live updates paused" pill (COR-144), so the two never stack. */
  whenReachable?: React.ReactNode;
}

export function SandboxHealthPill({ onHealth, whenReachable }: SandboxHealthPillProps) {
  const { t } = useTranslation();
  const { sandboxUrl } = useSandboxContext();
  const { reachable, downSince, checked, connection } = useSandboxReachability(sandboxUrl);
  const elapsed = useElapsedSince(downSince);
  const wording = sessionConnectionLabel(connection);
  const faulted = wording?.tone === 'danger';
  const dotColor = THEME.accent[useTone()].orange;
  const reduceMotion = useSafeReducedMotion();

  const show = checked && !reachable && faulted;

  // Amber dot ping animation (mirrors `animate-ping` on web), disabled under reduced motion.
  const [pingAnim] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!show || reduceMotion) return;
    const loop = Animated.loop(
      Animated.timing(pingAnim, {
        toValue: 1,
        duration: 1400,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [show, reduceMotion, pingAnim]);

  // Decoupled from `reachable`: when the live stream drops and reachability is
  // non-faulted (waking/connecting/unknown), `whenReachable` (LiveUpdatesPausedPill)
  // must still render rather than letting both pills suppress each other.
  if (!show) return whenReachable ? <>{whenReachable}</> : null;

  const pingScale = pingAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 2.2] });
  const pingOpacity = pingAnim.interpolate({ inputRange: [0, 1], outputRange: [0.6, 0] });

  return (
    <ComposerStatusPill
      dotColor={dotColor}
      ping={reduceMotion ? undefined : { scale: pingScale, opacity: pingOpacity }}
      label={t('sessionIssue.dropped.title')}
      elapsed={elapsed}
      actions={faulted && onHealth ? <ComposerStatusAction icon={CircleAlert} label={t('sessionIssue.actions.tryAgain')} onPress={onHealth} /> : null}
    />
  );
}
