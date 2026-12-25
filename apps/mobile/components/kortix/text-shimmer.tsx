/**
 * TextShimmer — quiet static working label.
 *
 * Shimmer sweeps and opacity pulses were removed from mobile thinking/activity
 * rows in favor of calm, static monochrome typography (`kortix-brand` motion
 * restraint). Exports (`TextShimmer`, `ToolMotionContext`, `LoopMotionContext`,
 * `RunningLoader`) stay intact so existing callers require zero churn.
 */

import { createContext, memo, useContext, useMemo, type ComponentProps } from 'react';
import { StyleSheet, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { useColorScheme } from 'nativewind';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { Text } from '@/components/ui/text';
import { THEME, withAlpha } from '@/lib/utils/theme';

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
  /** Kept for caller compatibility. */
  duration?: number;
  /** Kept for caller compatibility. */
  spread?: number;
  /** Layout of the wrapper (flex, min width). */
  containerStyle?: StyleProp<ViewStyle>;
}

/**
 * Whether the tool row around this label is live. A tool row in a finished
 * turn (Stop, an interrupt, a crash) provides `false` so `RunningLoader` draws
 * an empty box of the same size instead of a spinner.
 */
export const ToolMotionContext = createContext(true);

/**
 * Kept for caller compatibility; looping shimmer animations are off on mobile.
 */
export const LoopMotionContext = createContext(true);

/** The spinner twin for tool rows: while motion is off it keeps the box and draws nothing. */
export function RunningLoader({ size }: { size: number }) {
  return useContext(ToolMotionContext) ? (
    <KortixLoader customSize={size} />
  ) : (
    <View style={{ width: size, height: size }} />
  );
}

function labelColor(tone: TextShimmerTone, isDark: boolean): string {
  const t = isDark ? THEME.dark : THEME.light;
  return tone === 'muted' ? withAlpha(t.mutedForeground, 0.7) : t.mutedForeground;
}

export const TextShimmer = memo(function TextShimmer({
  children,
  variant,
  style,
  numberOfLines,
  tone = 'default',
  containerStyle,
}: TextShimmerProps) {
  const { colorScheme } = useColorScheme();
  const color = useMemo(() => labelColor(tone, colorScheme === 'dark'), [tone, colorScheme]);

  return (
    <View style={[styles.container, containerStyle]}>
      <Text variant={variant} style={[style, { color }]} numberOfLines={numberOfLines}>
        {children}
      </Text>
    </View>
  );
});
TextShimmer.displayName = 'TextShimmer';

const styles = StyleSheet.create({
  container: { flexShrink: 1, minWidth: 0 },
});
