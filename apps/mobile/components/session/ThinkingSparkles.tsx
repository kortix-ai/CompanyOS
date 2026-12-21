/**
 * ThinkingSparkles — the fill of the thinking slider at its top level (max).
 *
 * One Skia runtime shader: a left-to-right gradient with small sparkles that
 * drift slowly right and twinkle, each on its own phase. The lower levels
 * use a plain fill with no motion; only max carries this detail.
 *
 * Reduced motion: the clock stops, the sparkles stay where they are.
 */
import * as React from 'react';
import { StyleSheet } from 'react-native';
import { Canvas, Fill, Shader, Skia, useClock } from '@shopify/react-native-skia';
import { useDerivedValue } from 'react-native-reanimated';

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

let compiled: ReturnType<typeof Skia.RuntimeEffect.Make> | undefined;
function effect() {
  if (compiled === undefined) compiled = Skia.RuntimeEffect.Make(SKSL);
  return compiled;
}

function rgba(color: string): number[] {
  return Array.from(Skia.Color(color));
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
  const source = effect();
  const clock = useClock();
  const fromRgba = React.useMemo(() => rgba(from), [from]);
  const toRgba = React.useMemo(() => rgba(to), [to]);
  const uniforms = useDerivedValue(() => ({
    res: [width, height],
    t: still ? 0 : clock.value / 1000,
    from: fromRgba,
    to: toRgba,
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
