/**
 * DictationGlow — light that rises from the composer card's bottom edge with
 * the voice while a dictation take records, the mobile counterpart of the web
 * composer's voice glow. Soft ring-blue lobes (the brand accent: mobile has no
 * wallpaper to take colours from) widen and brighten with the newest
 * microphone level.
 *
 * It fills the card behind its content, clipped to the card's corners, and
 * takes no touches. Everything runs on the UI thread: `levels` is the shared
 * value `useDictation` writes, so the composer never re-renders per sample.
 * Reduced motion holds the glow still at a low level.
 */
import { Canvas, Circle, Group, RadialGradient, vec } from '@shopify/react-native-skia';
import * as React from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import {
  Easing,
  useDerivedValue,
  useReducedMotion,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

/** The ring blue (`--ring`, #0099ff) from its deep shade to its light tint. */
const DEEP = '#0077cc';
const RING = '#0099ff';
const TINT = '#99d6ff';
/** How long the glow takes to follow the voice; longer than the 80 ms sample, so it breathes, not flickers. */
const FOLLOW_MS = 180;
const FADE_MS = 320;
/** The lobes are circles stretched sideways into a low, wide bloom. */
const STRETCH_X = 2.4;
/** Reduced motion: a still glow at this level. */
const STILL_LEVEL = 0.35;

function transparent(hex: string): string {
  return `${hex}00`;
}

export function DictationGlow({
  levels,
  active,
  radius,
}: {
  levels: SharedValue<number[]>;
  /** Recording: the glow shows and follows the voice. Off, it fades out. */
  active: boolean;
  /** The card's corner radius, so the glow is clipped to the card. */
  radius: number;
}) {
  const reduceMotion = useReducedMotion();
  const [size, setSize] = React.useState({ width: 0, height: 0 });
  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  };

  const level = useDerivedValue(() => {
    if (reduceMotion) return STILL_LEVEL;
    const history = levels.value;
    const latest = history[history.length - 1] ?? 0;
    return withTiming(latest, { duration: FOLLOW_MS, easing: Easing.out(Easing.quad) });
  }, [reduceMotion]);
  const presence = useDerivedValue(
    () => withTiming(active ? 1 : 0, { duration: FADE_MS, easing: Easing.out(Easing.cubic) }),
    [active],
  );

  const { width, height } = size;
  const center = vec(width / 2, height + 6);
  // The wide, deep lobe and the brighter core: both grow with the voice, the core faster.
  const wideRadius = useDerivedValue(() => (width / STRETCH_X) * (0.45 + 0.35 * level.value), [width]);
  const coreRadius = useDerivedValue(() => (width / STRETCH_X) * (0.18 + 0.42 * level.value), [width]);
  const wideOpacity = useDerivedValue(() => presence.value * (0.55 + 0.45 * level.value));
  const coreOpacity = useDerivedValue(() => presence.value * (0.35 + 0.65 * level.value));

  return (
    <View
      pointerEvents="none"
      onLayout={onLayout}
      style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: 'hidden' }]}>
      {width > 0 ? (
        <Canvas style={StyleSheet.absoluteFill}>
          <Group transform={[{ scaleX: STRETCH_X }]} origin={center}>
            <Group opacity={wideOpacity}>
              <Circle c={center} r={wideRadius}>
                <RadialGradient c={center} r={wideRadius} colors={[RING, `${DEEP}80`, transparent(DEEP)]} />
              </Circle>
            </Group>
            <Group opacity={coreOpacity}>
              <Circle c={center} r={coreRadius}>
                <RadialGradient c={center} r={coreRadius} colors={[TINT, `${RING}99`, transparent(RING)]} />
              </Circle>
            </Group>
          </Group>
        </Canvas>
      ) : null}
    </View>
  );
}
