/**
 * TextShimmer: the "still going" label. A band of light sweeps over the text
 * from left to right, on the UI thread.
 *
 * The text is a mask over one gradient that slides under it. A transcript runs
 * at most a few of these at once: `LoopMotionContext` keeps every label but the
 * live one still.
 *
 * Reduced motion (the live OS toggle), `ToolMotionContext` of `false`, or
 * `LoopMotionContext` of `false`: still text in the base token colour.
 *
 * Tones:
 * - `default`: `mutedForeground` with a `foreground` band.
 * - `muted`: `mutedForeground` at 55% with a `mutedForeground` band.
 */

import { createContext, memo, useContext, useEffect, useMemo, useState, type ComponentProps, type ComponentType, type ReactElement } from 'react';
import MaskedViewBase from '@react-native-masked-view/masked-view';
import { LinearGradient } from 'expo-linear-gradient';
import { StyleSheet, View, type StyleProp, type TextStyle, type ViewProps, type ViewStyle } from 'react-native';
import { useColorScheme } from 'nativewind';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { Text } from '@/components/ui/text';
import { SHIMMER } from '@/lib/session/activity';
import { THEME, withAlpha } from '@/lib/utils/theme';

/** The library's types predate React 19's JSX. */
const MaskedView = MaskedViewBase as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;

/** Width of the light, from its first edge to its last. */
const BAND_WIDTH = 72;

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
  /** One sweep, in seconds (default 1.4), then a short rest. */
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
  // ends or a segment is appended. With motion off the sweep never starts.
  const motionOn = toolMotion && loopMotion && !reduceMotion;

  const [width, setWidth] = useState(0);
  const x = useSharedValue(-BAND_WIDTH);

  useEffect(() => {
    if (!motionOn || width === 0) return;
    x.value = -BAND_WIDTH;
    x.value = withRepeat(
      withSequence(
        // Constant speed: time passing, not a thing arriving.
        withTiming(width, { duration: duration * 1000, easing: Easing.linear }),
        withDelay(SHIMMER.holdMs, withTiming(-BAND_WIDTH, { duration: 0 })),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(x);
  }, [duration, motionOn, width, x]);

  const bandStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));

  const label = (color: string) => (
    <Text variant={variant} style={[style, { color }]} numberOfLines={numberOfLines}>
      {children}
    </Text>
  );

  if (!motionOn) return <View style={[styles.container, containerStyle]}>{label(base)}</View>;
  return (
    <View style={[styles.container, containerStyle]}>
      <MaskedView maskElement={label('black')} onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}>
        {/* Holds the label's size, and is what a screen reader reads. */}
        <View style={styles.hidden}>{label(base)}</View>
        <View style={[StyleSheet.absoluteFill, { backgroundColor: base }]} />
        <Animated.View style={[styles.band, bandStyle]}>
          <LinearGradient
            colors={[withAlpha(highlight, 0), highlight, withAlpha(highlight, 0)]}
            start={{ x: 0, y: 0.5 }}
            end={{ x: 1, y: 0.5 }}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
      </MaskedView>
    </View>
  );
});
TextShimmer.displayName = 'TextShimmer';

const styles = StyleSheet.create({
  container: { flexShrink: 1, minWidth: 0 },
  hidden: { opacity: 0 },
  band: { position: 'absolute', top: 0, bottom: 0, left: 0, width: BAND_WIDTH },
});

