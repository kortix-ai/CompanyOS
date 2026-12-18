/**
 * A `Pressable` whose style depends on the pressed state, with zero React
 * re-renders on `onPressIn` / `onPressOut`.
 *
 * NativeWind's css-interop wraps React Native's `Pressable` and drops a
 * function `style` (`style={({ pressed }) => …}`) on device — with every
 * layout rule inside it. Instead of calling `useState(false)` on every press
 * (which re-rendered each surface and its subtree twice per tap across ~25
 * components), we evaluate the rest and pressed style objects once per render
 * and drive only the pressed delta on the UI thread via Reanimated
 * (`SharedValue` + `useAnimatedStyle`), plus native `android_ripple` on
 * Android.
 */
import * as React from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { withAlpha } from '@/lib/utils/theme';

interface PressableSurfaceProps extends Omit<PressableProps, 'style'> {
  style: (state: { pressed: boolean }) => StyleProp<ViewStyle>;
  /**
   * Optional UI-thread press scale (e.g. `0.98` for interactive cards).
   * Defaults to `1` so full-width rows stay anchored unless opted in.
   */
  pressScale?: number;
}

const EMPTY_STYLE: ViewStyle = {};
const IDENTITY_TRANSFORM: NonNullable<ViewStyle['transform']> = [{ scale: 1 }];
const DEFAULT_ANDROID_RIPPLE = { borderless: false, foreground: true } as const;
const PRESS_EASING = Easing.bezier(0.23, 1, 0.32, 1);
const PRESS_IN_CONFIG = { duration: 110, easing: PRESS_EASING };
const PRESS_OUT_CONFIG = { duration: 150, easing: PRESS_EASING };

// Forward ref into JSX `<Pressable>` so NativeWind's css-interop compiles
// `className` cleanly on the inner Pressable while Reanimated strips and drives
// `animatedDelta` directly on the native view ref.
const InteropPressable = React.forwardRef<React.ComponentRef<typeof Pressable>, PressableProps>(
  function InteropPressable(props, ref) {
    return <Pressable ref={ref} {...props} />;
  },
);

const AnimatedPressable =
  typeof Animated?.createAnimatedComponent === 'function'
    ? Animated.createAnimatedComponent(InteropPressable)
    : null;

function flattenStyle(value: StyleProp<ViewStyle>): ViewStyle {
  if (!value) return EMPTY_STYLE;
  if (typeof StyleSheet?.flatten === 'function') {
    const flat = StyleSheet.flatten(value);
    if (flat && typeof flat === 'object' && !Array.isArray(flat)) return flat as ViewStyle;
  }
  if (Array.isArray(value)) {
    const merged: Record<string, unknown> = {};
    for (const item of value) {
      if (item && typeof item === 'object') Object.assign(merged, flattenStyle(item));
    }
    return merged as ViewStyle;
  }
  return typeof value === 'object' ? (value as ViewStyle) : EMPTY_STYLE;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

function computePressDelta(rest: ViewStyle, pressed: ViewStyle): {
  hasDelta: boolean;
  restDelta: ViewStyle;
  pressedDelta: ViewStyle;
} {
  const keys = new Set([...Object.keys(rest), ...Object.keys(pressed)]);
  const restDelta: Record<string, unknown> = {};
  const pressedDelta: Record<string, unknown> = {};
  let hasDelta = false;

  for (const key of keys) {
    const restVal = (rest as Record<string, unknown>)[key];
    const pressedVal = (pressed as Record<string, unknown>)[key];
    if (valuesEqual(restVal, pressedVal)) continue;
    hasDelta = true;
    if (key === 'opacity') {
      restDelta.opacity = restVal ?? 1;
      pressedDelta.opacity = pressedVal ?? 1;
    } else if (key === 'transform') {
      restDelta.transform = restVal ?? IDENTITY_TRANSFORM;
      pressedDelta.transform = pressedVal ?? IDENTITY_TRANSFORM;
    } else if (key === 'backgroundColor') {
      restDelta.backgroundColor = restVal ?? 'transparent';
      pressedDelta.backgroundColor = pressedVal ?? 'transparent';
    } else {
      restDelta[key] = restVal;
      pressedDelta[key] = pressedVal;
    }
  }

  return {
    hasDelta,
    restDelta: restDelta as ViewStyle,
    pressedDelta: pressedDelta as ViewStyle,
  };
}

function zeroAlphaColor(color: string): string {
  if (color.startsWith('hsl(')) return withAlpha(color, 0);
  if (color.startsWith('hsla(')) return color.replace(/,\s*[\d.]+\s*\)$/, ', 0)');
  return 'transparent';
}

function resolveColorPair(restVal: unknown, pressedVal: unknown): [string, string] | null {
  if (typeof restVal !== 'string' || typeof pressedVal !== 'string') return null;
  if (restVal === 'transparent' && pressedVal !== 'transparent') {
    return [zeroAlphaColor(pressedVal), pressedVal];
  }
  if (pressedVal === 'transparent' && restVal !== 'transparent') {
    return [restVal, zeroAlphaColor(restVal)];
  }
  return [restVal, pressedVal];
}

function extractSimpleScale(transform: ViewStyle['transform']): number | null {
  if (!Array.isArray(transform) || transform.length !== 1) return null;
  const entry = transform[0] as Record<string, unknown>;
  return typeof entry?.scale === 'number' && Object.keys(entry).length === 1 ? entry.scale : null;
}

export function PressableSurface({
  style,
  pressScale = 1,
  onPressIn,
  onPressOut,
  android_ripple,
  ...props
}: PressableSurfaceProps) {
  const pressed = useSharedValue(0);
  const reducedMotion = useReducedMotion() ?? false;
  const restStyle = flattenStyle(style({ pressed: false }));
  const pressedStyle = flattenStyle(style({ pressed: true }));
  const { hasDelta, restDelta, pressedDelta } = computePressDelta(restStyle, pressedStyle);

  const hasScale = pressScale !== 1 && !reducedMotion;
  const hasAnimation = hasDelta || hasScale;

  const hasOpacity = restDelta.opacity !== undefined || pressedDelta.opacity !== undefined;
  const restOpacity = typeof restDelta.opacity === 'number' ? restDelta.opacity : 1;
  const pressedOpacity = typeof pressedDelta.opacity === 'number' ? pressedDelta.opacity : 1;

  const bgPair =
    restDelta.backgroundColor !== undefined || pressedDelta.backgroundColor !== undefined
      ? resolveColorPair(restDelta.backgroundColor, pressedDelta.backgroundColor)
      : null;
  const borderPair =
    restDelta.borderColor !== undefined || pressedDelta.borderColor !== undefined
      ? resolveColorPair(restDelta.borderColor, pressedDelta.borderColor)
      : null;

  const hasTransformDelta = restDelta.transform !== undefined || pressedDelta.transform !== undefined;
  const restSimpleScale = hasTransformDelta ? extractSimpleScale(restDelta.transform) : null;
  const pressedSimpleScale = hasTransformDelta ? extractSimpleScale(pressedDelta.transform) : null;
  const baseTransform = !hasTransformDelta && Array.isArray(restStyle.transform) ? restStyle.transform : null;

  const animatedDelta = useAnimatedStyle(() => {
    const t = pressed.value;
    const out: Record<string, unknown> = t >= 0.5 ? { ...pressedDelta } : { ...restDelta };

    if (hasOpacity) {
      out.opacity = restOpacity + (pressedOpacity - restOpacity) * t;
    }
    if (bgPair) {
      out.backgroundColor = interpolateColor(t, [0, 1], bgPair);
    }
    if (borderPair) {
      out.borderColor = interpolateColor(t, [0, 1], borderPair);
    }
    if (hasTransformDelta) {
      if (restSimpleScale !== null && pressedSimpleScale !== null) {
        const deltaScale = restSimpleScale + (pressedSimpleScale - restSimpleScale) * t;
        const optScale = hasScale ? 1 + (pressScale - 1) * t : 1;
        out.transform = [{ scale: deltaScale * optScale }];
      } else if (hasScale) {
        const optScale = 1 + (pressScale - 1) * t;
        const active = (t >= 0.5 ? pressedDelta.transform : restDelta.transform) ?? IDENTITY_TRANSFORM;
        out.transform = Array.isArray(active) ? [...active, { scale: optScale }] : [{ scale: optScale }];
      }
    } else if (hasScale) {
      const scale = 1 + (pressScale - 1) * t;
      out.transform = baseTransform ? [...baseTransform, { scale }] : [{ scale }];
    }

    return out as ViewStyle;
  }, [
    restDelta,
    pressedDelta,
    hasOpacity,
    restOpacity,
    pressedOpacity,
    bgPair,
    borderPair,
    hasTransformDelta,
    restSimpleScale,
    pressedSimpleScale,
    hasScale,
    pressScale,
    baseTransform,
  ]);

  const resolvedRipple =
    android_ripple ?? (Platform.OS === 'android' && !props.disabled ? DEFAULT_ANDROID_RIPPLE : undefined);

  const handlePressIn = React.useCallback<NonNullable<PressableProps['onPressIn']>>(
    (event) => {
      if (hasAnimation && !props.disabled) {
        pressed.value = reducedMotion ? 1 : withTiming(1, PRESS_IN_CONFIG);
      }
      onPressIn?.(event);
    },
    [hasAnimation, onPressIn, pressed, props.disabled, reducedMotion],
  );

  const handlePressOut = React.useCallback<NonNullable<PressableProps['onPressOut']>>(
    (event) => {
      if (hasAnimation) {
        pressed.value = reducedMotion ? 0 : withTiming(0, PRESS_OUT_CONFIG);
      }
      onPressOut?.(event);
    },
    [hasAnimation, onPressOut, pressed, reducedMotion],
  );

  if (!AnimatedPressable) {
    return (
      <Pressable
        {...props}
        android_ripple={resolvedRipple}
        onPressIn={onPressIn}
        onPressOut={onPressOut}
        style={restStyle}
      />
    );
  }

  return (
    <AnimatedPressable
      {...props}
      android_ripple={resolvedRipple}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={hasAnimation ? [restStyle, animatedDelta] : restStyle}
    />
  );
}
