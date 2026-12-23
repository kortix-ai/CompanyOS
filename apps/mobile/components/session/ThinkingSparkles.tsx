/**
 * ThinkingSparkles — the fill of the thinking slider at its top level (max).
 *
 * - iOS: one Skia runtime shader with a left-to-right gradient and subtle
 *   drifting sparkles. When `still` is true (Reduce Motion), renders a static
 *   child without calling `useClock()` so no Skia frame loop runs.
 * - Android: skips Skia completely and renders a crisp `LinearGradient` with a
 *   lightweight GPU-composited Reanimated shimmer sweep (static when `still`).
 */
import * as React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import type * as SkiaModule from '@shopify/react-native-skia';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

const SKSL = `
uniform float2 res;
uniform float t;
uniform float4 from;
uniform float4 to;

float hash(float2 p) {
  return fract(sin(dot(p, float2(127.1, 311.7))) * 43758.5453);
}

half4 main(float2 xy) {
  float4 base = mix(from, to, clamp(xy.x / max(res.x, 1.0), 0.0, 1.0));
  // A slow drift to the right, one sparkle at most per 9pt cell.
  float2 p = xy - float2(t * 9.0, 0.0);
  float cell = 10.0;
  float2 c = floor(p / cell);
  float h = hash(c);
  float star = 0.0;
  if (h > 0.62) {
    float2 centre = (c + 0.2 + 0.6 * float2(hash(c + 3.1), hash(c + 7.7))) * cell;
    float d = length(p - centre);
    float size = 0.55 + 0.6 * fract(h * 13.0);
    float twinkle = 0.35 + 0.65 * (0.5 + 0.5 * sin(t * (1.6 + 2.0 * fract(h * 5.0)) + h * 40.0));
    star = smoothstep(size + 0.6, size - 0.3, d) * twinkle;
  }
  float3 col = mix(base.rgb, float3(1.0), star * 0.85);
  return half4(col, 1.0);
}
`;

// hex-allowlist: translucent white sheen over the accent gradient
const SHEEN_COLORS = ['rgba(255,255,255,0)', 'rgba(255,255,255,0.28)', 'rgba(255,255,255,0)'] as const;
const SHEEN_WIDTH = 56;
const SHEEN_SWEEP_MS = 2200;

type SkiaRuntime = typeof SkiaModule;
type SkiaEffect = NonNullable<ReturnType<SkiaRuntime['Skia']['RuntimeEffect']['Make']>>;

let cachedSkia: SkiaRuntime | null | undefined;
let compiled: SkiaEffect | null | undefined;

function loadSkia(): SkiaRuntime | null {
  if (Platform.OS === 'android') return null;
  if (cachedSkia !== undefined) return cachedSkia;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@shopify/react-native-skia') as Partial<SkiaRuntime> | null | undefined;
    cachedSkia =
      mod && mod.Canvas && typeof mod.Skia?.RuntimeEffect?.Make === 'function' && typeof mod.useClock === 'function'
        ? (mod as SkiaRuntime)
        : null;
  } catch {
    cachedSkia = null;
  }
  return cachedSkia;
}

function getEffect(skia: SkiaRuntime): SkiaEffect | null {
  if (compiled === undefined) compiled = skia.Skia.RuntimeEffect.Make(SKSL) ?? null;
  return compiled;
}

function rgba(skia: SkiaRuntime, color: string): number[] {
  return Array.from(skia.Skia.Color(color));
}

function FallbackSparkles({
  width,
  from,
  to,
  still,
}: {
  width: number;
  from: string;
  to: string;
  still: boolean;
}) {
  const sheenX = useSharedValue(-SHEEN_WIDTH);

  React.useEffect(() => {
    if (still || width <= 0) return;
    sheenX.value = -SHEEN_WIDTH;
    sheenX.value = withRepeat(
      withSequence(
        withTiming(width, { duration: SHEEN_SWEEP_MS, easing: Easing.linear }),
        withTiming(-SHEEN_WIDTH, { duration: 0 }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(sheenX);
  }, [still, width, sheenX]);

  const sheenStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: sheenX.value }],
  }));

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      <LinearGradient
        colors={[from, to]}
        start={{ x: 0, y: 0.5 }}
        end={{ x: 1, y: 0.5 }}
        style={StyleSheet.absoluteFill}
      />
      {!still ? (
        <Animated.View style={[styles.sheen, sheenStyle]}>
          <LinearGradient
            colors={[...SHEEN_COLORS]}
            start={{ x: 0, y: 0.5 }}
            end={{ x: 1, y: 0.5 }}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
      ) : null}
    </View>
  );
}

/** Static iOS shader frame — mounts no `useClock()` so Reduce Motion runs zero frames. */
function StaticSkiaSparkles({
  skia,
  source,
  width,
  height,
  fromRgba,
  toRgba,
}: {
  skia: SkiaRuntime;
  source: SkiaEffect;
  width: number;
  height: number;
  fromRgba: number[];
  toRgba: number[];
}) {
  const { Canvas, Fill, Shader } = skia;
  const uniforms = React.useMemo(
    () => ({
      res: [width, height],
      t: 0,
      from: fromRgba,
      to: toRgba,
    }),
    [width, height, fromRgba, toRgba],
  );
  return (
    <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
      <Fill>
        <Shader source={source} uniforms={uniforms} />
      </Fill>
    </Canvas>
  );
}

/** Animated iOS shader — isolates `useClock()` so it only mounts when motion is active. */
function AnimatedSkiaSparkles({
  skia,
  source,
  width,
  height,
  fromRgba,
  toRgba,
}: {
  skia: SkiaRuntime;
  source: SkiaEffect;
  width: number;
  height: number;
  fromRgba: number[];
  toRgba: number[];
}) {
  const { Canvas, Fill, Shader, useClock } = skia;
  const clock = useClock();
  const uniforms = useDerivedValue(() => ({
    res: [width, height],
    t: clock.value / 1000,
    from: fromRgba,
    to: toRgba,
  }));
  return (
    <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
      <Fill>
        <Shader source={source} uniforms={uniforms} />
      </Fill>
    </Canvas>
  );
}

function SkiaThinkingSparkles({
  skia,
  source,
  width,
  height,
  from,
  to,
  still,
}: {
  skia: SkiaRuntime;
  source: SkiaEffect;
  width: number;
  height: number;
  from: string;
  to: string;
  still: boolean;
}) {
  const fromRgba = React.useMemo(() => rgba(skia, from), [skia, from]);
  const toRgba = React.useMemo(() => rgba(skia, to), [skia, to]);
  if (still) {
    return (
      <StaticSkiaSparkles
        skia={skia}
        source={source}
        width={width}
        height={height}
        fromRgba={fromRgba}
        toRgba={toRgba}
      />
    );
  }
  return (
    <AnimatedSkiaSparkles
      skia={skia}
      source={source}
      width={width}
      height={height}
      fromRgba={fromRgba}
      toRgba={toRgba}
    />
  );
}

export function ThinkingSparkles({
  width,
  height,
  from,
  to,
  still,
}: {
  width: number;
  height: number;
  from: string;
  to: string;
  /** Reduced motion: no clock. */
  still: boolean;
}) {
  if (width <= 0) return null;
  const skia = Platform.OS === 'android' ? null : loadSkia();
  const source = skia ? getEffect(skia) : null;
  if (!skia || !source) {
    return <FallbackSparkles width={width} from={from} to={to} still={still} />;
  }
  return (
    <SkiaThinkingSparkles
      skia={skia}
      source={source}
      width={width}
      height={height}
      from={from}
      to={to}
      still={still}
    />
  );
}

const styles = StyleSheet.create({
  sheen: { position: 'absolute', top: 0, bottom: 0, left: 0, width: SHEEN_WIDTH },
});
