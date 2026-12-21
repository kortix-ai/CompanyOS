/**
 * ThinkingPixels — the dithered pixel fill of the thinking slider.
 *
 * One Skia runtime shader fills the track with a grid of square pixels. Left
 * of the thumb the pixels are Bayer-dithered: sparse at Default, denser
 * toward the thumb, solid right under it. A slow wave runs through the
 * threshold, so the grid shimmers while the sheet is open. Right of the thumb
 * a faint pixel grid shows the levels still to reach.
 *
 * At the top level (`maxness` → 1) the pixels take the accent colour and a
 * few cells twinkle to full brightness each frame.
 *
 * Reduced motion: the clock stops, so the grid is still and only follows the
 * thumb.
 */
import * as React from 'react';
import { StyleSheet } from 'react-native';
import { Canvas, Fill, Shader, Skia, useClock } from '@shopify/react-native-skia';
import { useDerivedValue, type SharedValue } from 'react-native-reanimated';

const SKSL = `
uniform float2 res;
uniform float edge;
uniform float t;
uniform float maxness;
uniform float cell;
uniform float4 ink;
uniform float4 accent;

float bayer2(float2 a) {
  a = floor(a);
  return fract(a.x / 2.0 + a.y * a.y * 0.75);
}
float bayer4(float2 a) {
  return bayer2(0.5 * a) * 0.25 + bayer2(a);
}
float hash(float2 p) {
  return fract(sin(dot(p, float2(12.9898, 78.233))) * 43758.5453);
}

half4 main(float2 xy) {
  float2 c = floor(xy / cell);
  float2 local = fract(xy / cell);
  // A 1px-ish gap between cells keeps them reading as pixels.
  if (local.x > 0.74 || local.y > 0.74) return half4(0.0);

  float cx = (c.x + 0.5) * cell;
  float threshold = bayer4(c);
  float4 color = mix(ink, accent, maxness);
  float alpha = 0.0;

  if (cx <= edge) {
    float u = clamp(cx / max(edge, 1.0), 0.0, 1.0);
    // Density ramps toward the thumb; a wave rolls right through it.
    float wave = 0.16 * sin(cx * 0.09 - t * 5.0);
    float d = 0.14 + 0.86 * pow(u, 1.5) + wave;
    if (edge - cx < cell * 2.0) d = 1.0;
    if (d > threshold) alpha = 0.28 + 0.5 * u;
    // Max: a few cells flash to full strength, re-rolled 9 times a second.
    float spark = hash(c + floor(t * 9.0));
    if (spark > 0.9) alpha = max(alpha, maxness * (0.55 + 0.45 * fract(spark * 7.0)));
  } else {
    // The road ahead: a sparse, still grid.
    if (threshold < 0.07) alpha = 0.11;
  }
  return half4(color.rgb * alpha, alpha);
}
`;

let compiled: ReturnType<typeof Skia.RuntimeEffect.Make> | undefined;
function effect() {
  if (compiled === undefined) compiled = Skia.RuntimeEffect.Make(SKSL);
  return compiled;
}

function rgba(color: string): number[] {
  return Array.from(Skia.Color(color));
}

/** Pixel size in points. */
const CELL = 3.5;

export function ThinkingPixels({
  width,
  height,
  edge,
  maxness,
  ink,
  accent,
  still,
}: {
  width: number;
  height: number;
  /** x (points) where the fill ends: the thumb's centre. */
  edge: SharedValue<number>;
  /** 0 → 1 while the thumb is on the top level. */
  maxness: SharedValue<number>;
  ink: string;
  accent: string;
  /** Reduced motion: no clock. */
  still: boolean;
}) {
  const source = effect();
  const clock = useClock();
  const inkRgba = React.useMemo(() => rgba(ink), [ink]);
  const accentRgba = React.useMemo(() => rgba(accent), [accent]);
  const uniforms = useDerivedValue(() => ({
    res: [width, height],
    edge: edge.value,
    t: still ? 0 : clock.value / 1000,
    maxness: maxness.value,
    cell: CELL,
    ink: inkRgba,
    accent: accentRgba,
  }));
  if (!source || width <= 0) return null;
  return (
    <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
      <Fill>
        <Shader source={source} uniforms={uniforms} />
      </Fill>
    </Canvas>
  );
}
