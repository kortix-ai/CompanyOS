/**
 * TextShimmer — the "still going" label: a gentle UI-thread opacity pulse on
 * both iOS and Android (zero `RNCMaskedView` offscreen bitmap compositing on
 * every 120Hz frame).
 *
 * Reduced motion (the live OS toggle), `ToolMotionContext` of `false`, or
 * `LoopMotionContext` of `false`: draws still text in the base token colour
 * with no animation.
 *
 * Tones:
 * - `default` — `foreground` highlight pulsing down to `PULSE_MIN_OPACITY`,
 *   `mutedForeground` when still.
 * - `muted` — `mutedForeground` highlight pulsing down to `PULSE_MIN_OPACITY`,
 *   `mutedForeground` at 55% when still.
 */

import { createContext, memo, useContext, useEffect, useMemo, type ComponentProps } from 'react';
import { StyleSheet, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { useColorScheme } from 'nativewind';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { Text } from '@/components/ui/text';
import { SHIMMER } from '@/lib/session/activity';
import { THEME, withAlpha } from '@/lib/utils/theme';

/** Lower bound for the UI-thread opacity pulse (matches base/highlight contrast). */
const PULSE_MIN_OPACITY = 0.45;

type TextShimmerTone = 'default' | 'muted';

type TextVariant = ComponentProps<typeof Text>['variant'];

interface TextShimmerProps {
  children: string;
  /** The closest `Text` variant; `style` overrides size, leading, and weight. */
  variant?: TextVariant;
  /** Typography of the label. */
  style?: StyleProp<TextStyle>;
  numberOfLines?: number;
  tone?: TextShimmerTone;
  /** Cycle duration in seconds (default 2). */
  duration?: number;
  /** Kept for caller compatibility with web `text-shimmer`. */
  spread?: number;
  /** Layout of the wrapper (flex, min width). */
  containerStyle?: StyleProp<ViewStyle>;
}

/**
 * Whether the tool row around this label may animate. A tool row in a finished
 * turn (Stop, an interrupt, a crash) provides `false`: its call will never
 * finish, so `TextShimmer` draws still text and `RunningLoader` draws no loader.
 */
export const ToolMotionContext = createContext(true);

/**
 * Whether looping decorative motion (text shimmer, dot matrix) may run here.
 * A turn provides `true` to its running bursts' summaries and to its trailing
 * segment only, and `false` to everything while it is off screen; the rest draw
 * still. Unlike `ToolMotionContext`, it does not gate `RunningLoader`.
 */
export const LoopMotionContext = createContext(true);

/** The spinner twin of `TextShimmer`: while motion is off it keeps the box and draws nothing. */
export function RunningLoader({ size }: { size: number }) {
  return useContext(ToolMotionContext) ? <KortixLoader customSize={size} /> : <View style={{ width: size, height: size }} />;
}

function shimmerColors(tone: TextShimmerTone, isDark: boolean) {
  const t = isDark ? THEME.dark : THEME.light;
  if (tone === 'muted') {
    return { base: withAlpha(t.mutedForeground, 0.55), highlight: t.mutedForeground };
  }
  return { base: t.mutedForeground, highlight: t.foreground };
}

export const TextShimmer = memo(function TextShimmer({
  children,
  variant,
  style,
  numberOfLines,
  tone = 'default',
  duration = SHIMMER.sweepMs / 1000,
  containerStyle,
}: TextShimmerProps) {
  const { colorScheme } = useColorScheme();
  const { base, highlight } = useMemo(() => shimmerColors(tone, colorScheme === 'dark'), [tone, colorScheme]);
  const toolMotion = useContext(ToolMotionContext);
  const loopMotion = useContext(LoopMotionContext);
  const reduceMotion = useReducedMotion();
  // All hooks run every render: a mounted label's contexts flip when a turn
  // ends or a segment is appended. With motion off the pulse never starts.
  const motionOn = toolMotion && loopMotion && !reduceMotion;

  const pulseOpacity = useSharedValue(1);

  useEffect(() => {
    if (!motionOn) {
      cancelAnimation(pulseOpacity);
      pulseOpacity.value = 1;
      return;
    }
    // Smooth UI-thread opacity pulse on both iOS and Android — avoids
    // RNCMaskedView offscreen bitmap compositing every 120Hz frame.
    const halfMs = Math.max(400, Math.round((duration * 1000) / 2));
    pulseOpacity.value = 1;
    pulseOpacity.value = withRepeat(
      withSequence(
        withTiming(PULSE_MIN_OPACITY, { duration: halfMs, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: halfMs, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => {
      cancelAnimation(pulseOpacity);
      pulseOpacity.value = 1;
    };
  }, [duration, motionOn, pulseOpacity]);

  const pulseStyle = useAnimatedStyle(() => ({
    opacity: pulseOpacity.value,
  }));

  return (
    <Animated.View style={[styles.container, containerStyle, motionOn ? pulseStyle : undefined]}>
      <Text
        variant={variant}
        style={[style, { color: motionOn ? highlight : base }]}
        numberOfLines={numberOfLines}
      >
        {children}
      </Text>
    </Animated.View>
  );
});
TextShimmer.displayName = 'TextShimmer';

const styles = StyleSheet.create({
  container: { flexShrink: 1, minWidth: 0 },
});

