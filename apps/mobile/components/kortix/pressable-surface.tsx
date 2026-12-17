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
import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';

interface PressableSurfaceProps extends Omit<PressableProps, 'style'> {
  style: (state: { pressed: boolean }) => StyleProp<ViewStyle>;
}

const EMPTY_STYLE: ViewStyle = {};
const IDENTITY_TRANSFORM: NonNullable<ViewStyle['transform']> = [{ scale: 1 }];
const DEFAULT_ANDROID_RIPPLE = { borderless: false, foreground: true } as const;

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

export function PressableSurface({
  style,
  onPressIn,
  onPressOut,
  android_ripple,
  ...props
}: PressableSurfaceProps) {
  const pressed = useSharedValue(0);
  const restStyle = flattenStyle(style({ pressed: false }));
  const pressedStyle = flattenStyle(style({ pressed: true }));
  const { hasDelta, restDelta, pressedDelta } = computePressDelta(restStyle, pressedStyle);

  const animatedDelta = useAnimatedStyle(
    () => (pressed.value ? pressedDelta : restDelta),
    [restDelta, pressedDelta],
  );

  const resolvedRipple =
    android_ripple ?? (Platform.OS === 'android' && !props.disabled ? DEFAULT_ANDROID_RIPPLE : undefined);

  const handlePressIn = React.useCallback<NonNullable<PressableProps['onPressIn']>>(
    (event) => {
      if (hasDelta && !props.disabled) pressed.value = 1;
      onPressIn?.(event);
    },
    [hasDelta, onPressIn, pressed, props.disabled],
  );

  const handlePressOut = React.useCallback<NonNullable<PressableProps['onPressOut']>>(
    (event) => {
      if (pressed.value !== 0) pressed.value = 0;
      onPressOut?.(event);
    },
    [onPressOut, pressed],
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
      style={hasDelta ? [restStyle, animatedDelta] : restStyle}
    />
  );
}
