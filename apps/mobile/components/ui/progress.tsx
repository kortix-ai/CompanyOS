import { cn } from '@/lib/utils/index';
import * as ProgressPrimitive from '@rn-primitives/progress';
import { Platform, View } from 'react-native';
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useDerivedValue,
  withSpring,
} from 'react-native-reanimated';

// Resolve Reanimated's `useReducedMotion` once at module load so minimal bun
// test harnesses that stub `react-native-reanimated` without it still link.
const useSafeReducedMotion: () => boolean = (() => {
  try {
    const mod = require('react-native-reanimated') as { useReducedMotion?: () => boolean };
    if (typeof mod?.useReducedMotion === 'function') return mod.useReducedMotion;
  } catch {
    // Minimal test stub without react-native-reanimated.
  }
  return () => false;
})();

function Progress({
  className,
  value,
  indicatorClassName,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.Root> & {
  indicatorClassName?: string;
}) {
  return (
    <ProgressPrimitive.Root
      className={cn('bg-primary/20 relative h-2 w-full overflow-hidden rounded-full', className)}
      {...props}>
      <Indicator value={value} className={indicatorClassName} />
    </ProgressPrimitive.Root>
  );
}

export { Progress };

// iOS and Android render the spring indicator; a web build never loads this module.
const Indicator = Platform.OS === 'web' ? WebIndicator : NativeIndicator;

type IndicatorProps = {
  value: number | undefined | null;
  className?: string;
};

function WebIndicator({ value, className }: IndicatorProps) {
  return (
    <View
      className={cn('bg-primary h-full w-full flex-1 transition-all motion-reduce:transition-none', className)}
      style={{ transform: `translateX(-${100 - (value ?? 0)}%)` }}>
      <ProgressPrimitive.Indicator className={cn('h-full w-full', className)} />
    </View>
  );
}

function NativeIndicator({ value, className }: IndicatorProps) {
  const reduceMotion = useSafeReducedMotion();
  const progress = useDerivedValue(() => value ?? 0);

  const indicator = useAnimatedStyle(() => {
    const width = `${interpolate(progress.value, [0, 100], [1, 100], Extrapolation.CLAMP)}%` as const;
    return {
      width: reduceMotion ? width : withSpring(width, { overshootClamping: true }),
    };
  });

  return (
    <ProgressPrimitive.Indicator asChild>
      <Animated.View style={indicator} className={cn('bg-foreground h-full', className)} />
    </ProgressPrimitive.Indicator>
  );
}

