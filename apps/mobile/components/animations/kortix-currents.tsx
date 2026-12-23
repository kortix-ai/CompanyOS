/**
 * KortixCurrents — the mobile port of the web `mark-effects/kortix-currents`.
 *
 * Ambient currents flow across the whole frame. The Kortix mark is NEVER drawn:
 * no outline, no stroke, no fill. Particles are seeded along the mark's outline
 * and glow in Kortix orange as they drift off it, so the logo forms out of the
 * glow alone and fades where the flow has moved on. Eases in over ~1.8s.
 *
 * Rendering notes (these differ from web, which has a real 2D canvas):
 *  - Web accumulates motion trails by painting a translucent fade rect over the
 *    previous frame. Skia's <Canvas> is immediate-mode with no persistent
 *    backbuffer, so each particle instead draws a pre-rendered *streak* sprite
 *    rotated to its flow angle. Same read, one draw call.
 *  - Web rasterizes the symbol and samples its alpha to find the edge band.
 *    Here `ContourMeasureIter` walks the path outline directly, which is both
 *    exact and cheaper.
 *  - Everything is a single `drawAtlas`, so particle count costs a buffer write
 *    per frame rather than a draw call.
 */

import * as React from 'react';
import { AccessibilityInfo, Platform, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import type * as SkiaModule from '@shopify/react-native-skia';
import type { SkImage, SkRSXform, SkRect } from '@shopify/react-native-skia';
import { LinearGradient } from 'expo-linear-gradient';
import { useFrameCallback, useSharedValue } from 'react-native-reanimated';

import { KORTIX_SYMBOL_PATH, SYMBOL_ASPECT, SYMBOL_HEIGHT, clamp01, flowAngle } from '@/lib/effects/mark-math';
import { THEME, withAlpha } from '@/lib/utils/theme';

type SkiaRuntime = typeof SkiaModule;

let cachedSkia: SkiaRuntime | null | undefined;

/**
 * Lazy-load Skia on non-Android platforms only so Android never requires
 * `@shopify/react-native-skia` or runs the 1,200-particle `<Atlas>` simulation.
 */
function loadSkia(): SkiaRuntime | null {
  if (Platform.OS === 'android') return null;
  if (cachedSkia !== undefined) return cachedSkia;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@shopify/react-native-skia') as Partial<SkiaRuntime> | null | undefined;
    cachedSkia =
      mod && mod.Atlas && mod.Canvas && mod.Skia && typeof mod.useRSXformBuffer === 'function'
        ? (mod as SkiaRuntime)
        : null;
  } catch {
    cachedSkia = null;
  }
  return cachedSkia;
}

// ── Palettes — dark mirrors the web effect ───────────────────────────────────
// The canvas fill is the theme background token, so the hero meets the screen
// with no seam. Particle colors are fixed brand glow, not themed UI surfaces.
//
// Skia's native CSS parser (cpp/api/third_party/CSSColorParser.cpp) strips all
// spaces, then splits arguments on commas — so THEME's `hsl(0 0% 100%)` parses
// to an empty color. `withAlpha(token, 1)` emits `hsla(0, 0%, 100%, 1)`, which
// it reads correctly.
type CurrentsTone = 'dark' | 'light';

type Palette = {
  ink: string;
  ambient: string;
  ambientOrange: string;
  glowOrange: string;
  /** The mark's secondary glow: white on dark, graphite on light. */
  glowNeutral: string;
  /** Additive on dark (glow blooms); multiply on light (glow reads as ink). */
  blendMode: 'plus' | 'multiply';
};

const PALETTES: Record<CurrentsTone, Palette> = {
  dark: {
    ink: withAlpha(THEME.dark.background, 1),
    ambient: 'rgba(232,232,232,0.42)', // hex-allowlist: near-white rgb(232,232,232) streak at 42%
    ambientOrange: 'rgba(224,138,51,0.80)', // hex-allowlist: Kortix orange rgb(224,138,51) streak at 80%
    glowOrange: 'rgba(240,150,62,0.46)', // hex-allowlist: Kortix orange rgb(240,150,62) glow at 46%
    glowNeutral: 'rgba(255,255,255,0.38)', // hex-allowlist: white rgb(255,255,255) glow at 38%
    blendMode: 'plus',
  },
  light: {
    ink: withAlpha(THEME.light.background, 1),
    ambient: 'rgba(23,23,23,0.22)', // hex-allowlist: near-black rgb(23,23,23) streak at 22%
    ambientOrange: 'rgba(224,138,51,0.70)', // hex-allowlist: Kortix orange rgb(224,138,51) streak at 70%
    glowOrange: 'rgba(230,128,40,0.62)', // hex-allowlist: Kortix orange rgb(230,128,40) glow at 62%
    glowNeutral: 'rgba(23,23,23,0.30)', // hex-allowlist: near-black rgb(23,23,23) glow at 30%
    blendMode: 'multiply',
  },
};

// ── Simulation constants ─────────────────────────────────────────────────────
// COUNT is 1200 vs the web's 2400: each particle costs one JSI write into the
// RSXform buffer per frame, and 1200 holds 60fps on mid-tier devices.
const COUNT = 1200;
// More edge particles than web (0.42): each glow sprite is small, so the mark's
// outline needs more of them to read as a continuous glow rather than beads.
const EDGE_RATIO = 0.55;
const SPEED = 1.0;
const AMBIENT_ORANGE_RATIO = 0.14;
const GLOW_ORANGE_RATIO = 0.78;
const REVEAL_MS = 1800;
const TIME_SCALE = 4200;

/**
 * How far, in px, a glow particle drifts off the outline before it has fully
 * faded. Web tests each particle's *position* against a rasterized edge band,
 * so its glow is replenished by any particle wandering onto the mark. Here a
 * particle instead fades with distance from where it spawned — which only reads
 * the same if edge particles are short-lived enough to keep respawning on the
 * outline. Hence EDGE_LIFE below is derived from this, not chosen freely.
 */
const GLOW_DRIFT = 10;
const EDGE_LIFE_MIN = 2;
const EDGE_LIFE_RANGE = GLOW_DRIFT / SPEED;

/** Spacing, in px, between sampled points along the mark's outline. */
const EDGE_SPACING = 1.5;

// ── Sprite sheet — 4 cells of 32px: streaks (white/orange), glows (orange/white)
const CELL = 32;
const CELL_AMBIENT = 0;
const CELL_AMBIENT_ORANGE = 1;
const CELL_GLOW_ORANGE = 2;
const CELL_GLOW_WHITE = 3;

// Sprites are authored in a 32px cell; these scale them onto the screen.
// GLOW_SCALE lands the glow at ~8px, matching the web's GLOW_SIZE of 6.
const STREAK_SCALE = 0.65;
const GLOW_SCALE = 0.26;

type Particle = {
  x: number;
  y: number;
  /** Spawn point — edge particles fade as they drift away from it. */
  ox: number;
  oy: number;
  life: number;
  edge: boolean;
};

/**
 * Renders the 4 sprites once into a CPU surface. `Surface.Make` (not
 * `MakeOffscreen`) so this works before a GPU context exists. Disposes every
 * temporary Skia JSI object (`SkSurface`, `SkPaint`, `SkShader`, `SkPath`,
 * `SkPathBuilder`, `SkHostRect`) before returning the snapshot.
 */
function makeSpriteSheet(skia: SkiaRuntime, palette: Palette): SkImage | null {
  const { PaintStyle, Skia, StrokeCap, TileMode } = skia;
  const surface = Skia.Surface.Make(CELL * 4, CELL);
  if (!surface) return null;

  try {
    const canvas = surface.getCanvas();

    const drawStreak = (cell: number, color: string) => {
      const x0 = cell * CELL + 5;
      const x1 = cell * CELL + 27;
      const paint = Skia.Paint();
      const shader = Skia.Shader.MakeLinearGradient(
        Skia.Point(x0, 0),
        Skia.Point(x1, 0),
        [Skia.Color('rgba(0,0,0,0)'), Skia.Color(color)], // hex-allowlist: transparent gradient stop, not themed
        [0, 1],
        TileMode.Clamp
      );
      const builder = Skia.PathBuilder.Make().moveTo(x0, CELL / 2).lineTo(x1, CELL / 2);
      const path = builder.build();
      try {
        paint.setAntiAlias(true);
        paint.setStyle(PaintStyle.Stroke);
        paint.setStrokeWidth(2.4);
        paint.setStrokeCap(StrokeCap.Round);
        // Comet: transparent at the tail, full colour at the head.
        paint.setShader(shader);
        // Skia 2.14: `SkPath` is immutable; a `PathBuilder` draws it.
        canvas.drawPath(path, paint);
      } finally {
        path.dispose();
        builder.dispose();
        shader.dispose();
        paint.dispose();
      }
    };

    const drawGlow = (cell: number, color: string) => {
      const cx = cell * CELL + CELL / 2;
      const paint = Skia.Paint();
      const shader = Skia.Shader.MakeRadialGradient(
        Skia.Point(cx, CELL / 2),
        CELL / 2,
        [Skia.Color(color), Skia.Color('rgba(0,0,0,0)')], // hex-allowlist: transparent gradient stop, not themed
        [0, 1],
        TileMode.Clamp
      );
      const rect = Skia.XYWHRect(cell * CELL, 0, CELL, CELL);
      try {
        paint.setAntiAlias(true);
        paint.setShader(shader);
        canvas.drawRect(rect, paint);
      } finally {
        rect.dispose();
        shader.dispose();
        paint.dispose();
      }
    };

    drawStreak(CELL_AMBIENT, palette.ambient);
    drawStreak(CELL_AMBIENT_ORANGE, palette.ambientOrange);
    drawGlow(CELL_GLOW_ORANGE, palette.glowOrange);
    drawGlow(CELL_GLOW_WHITE, palette.glowNeutral);

    return surface.makeImageSnapshot();
  } finally {
    surface.dispose();
  }
}

/**
 * Manages the pre-rendered sprite-sheet `SkImage` for `palette`. Disposes the
 * previous snapshot on theme change and unmount; matching `palette` before
 * returning ensures `<Atlas>` drops any reference to an outgoing image before
 * cleanup disposes it.
 */
function useSpriteSheet(skia: SkiaRuntime, palette: Palette): SkImage | null {
  const [entry, setEntry] = React.useState<{ palette: Palette; image: SkImage } | null>(null);
  React.useEffect(() => {
    const next = makeSpriteSheet(skia, palette);
    if (!next) {
      setEntry(null);
      return;
    }
    setEntry({ palette, image: next });
    return () => {
      next.dispose();
    };
  }, [skia, palette]);
  return entry?.palette === palette ? entry.image : null;
}

/**
 * Points along the mark's outline, fitted to the frame. Walking the contours is
 * exact — no rasterize-and-threshold step like the web version needs.
 *
 * `markCenterY` is where the mark's centre sits as a fraction of the frame
 * height; the field itself always fills the frame.
 */
function buildEdgePoints(skia: SkiaRuntime, width: number, height: number, markCenterY: number): number[] {
  const { Skia } = skia;
  const symbol = Skia.Path.MakeFromSVGString(KORTIX_SYMBOL_PATH);
  if (!symbol) return [];

  const size = Math.min(height * 0.64, (width * 0.64) / SYMBOL_ASPECT);
  const scale = size / SYMBOL_HEIGHT;
  const w = size * SYMBOL_ASPECT;
  const h = size;

  const matrix = Skia.Matrix();
  matrix.translate((width - w) / 2, height * markCenterY - h / 2);
  matrix.scale(scale, scale);
  const builder = Skia.PathBuilder.MakeFromPath(symbol);
  const path = builder.transform(matrix).build();
  const iter = Skia.ContourMeasureIter(path, false, 1);

  try {
    const points: number[] = [];
    let contour = iter.next();
    while (contour) {
      try {
        const length = contour.length();
        for (let d = 0; d < length; d += EDGE_SPACING) {
          const [pos] = contour.getPosTan(d);
          points.push(pos.x, pos.y);
        }
      } finally {
        contour.dispose();
      }
      contour = iter.next();
    }
    return points;
  } finally {
    iter.dispose();
    path.dispose();
    builder.dispose();
    matrix.dispose();
    symbol.dispose();
  }
}

function seedParticles(width: number, height: number, edgePoints: number[]): Particle[] {
  const edgeCount = Math.round(COUNT * EDGE_RATIO);
  const hasEdge = edgePoints.length > 0;

  return Array.from({ length: COUNT }, (_, i) => {
    if (i < edgeCount && hasEdge) {
      const k = Math.floor(Math.random() * (edgePoints.length / 2)) * 2;
      const x = edgePoints[k] + (Math.random() - 0.5) * 3;
      const y = edgePoints[k + 1] + (Math.random() - 0.5) * 3;
      return {
        x,
        y,
        ox: x,
        oy: y,
        life: EDGE_LIFE_MIN + Math.random() * EDGE_LIFE_RANGE,
        edge: true,
      };
    }
    const x = Math.random() * width;
    const y = Math.random() * height;
    return { x, y, ox: x, oy: y, life: 100 + Math.random() * 260, edge: false };
  });
}

/**
 * Which sprite each particle draws. Fixed at seed time so the `sprites` array
 * stays a static prop, index-aligned with the animated transform buffer.
 */
function buildSprites(skia: SkiaRuntime, particles: Particle[]): SkRect[] {
  const { Skia } = skia;
  return particles.map((p, i) => {
    // Deterministic per index — mirrors the web's random tint ratios without
    // needing to re-pick a sprite every respawn.
    const tint = ((i * 2654435761) % 1000) / 1000;
    const cell = p.edge
      ? tint < GLOW_ORANGE_RATIO
        ? CELL_GLOW_ORANGE
        : CELL_GLOW_WHITE
      : tint < AMBIENT_ORANGE_RATIO
        ? CELL_AMBIENT_ORANGE
        : CELL_AMBIENT;
    return Skia.XYWHRect(cell * CELL, 0, CELL, CELL);
  });
}

// ── Animated field ───────────────────────────────────────────────────────────
function CurrentsField({
  skia,
  width,
  height,
  markCenterY,
  palette,
  paused,
}: {
  skia: SkiaRuntime;
  width: number;
  height: number;
  markCenterY: number;
  palette: Palette;
  paused: boolean;
}) {
  const { Atlas, Canvas, Fill, useRSXformBuffer } = skia;
  const image = useSpriteSheet(skia, palette);
  const edgePoints = React.useMemo(
    () => buildEdgePoints(skia, width, height, markCenterY),
    [skia, width, height, markCenterY]
  );
  const seeded = React.useMemo(
    () => seedParticles(width, height, edgePoints),
    [width, height, edgePoints]
  );
  const [spriteState, setSpriteState] = React.useState<{ seeded: Particle[]; sprites: SkRect[] } | null>(null);
  React.useEffect(() => {
    const next = buildSprites(skia, seeded);
    setSpriteState({ seeded, sprites: next });
    return () => {
      for (const rect of next) (rect as { dispose?: () => void }).dispose?.();
    };
  }, [skia, seeded]);
  const sprites = spriteState?.seeded === seeded ? spriteState.sprites : null;

  // Elapsed animation time. Accumulates frame deltas instead of using time since
  // the first frame, so pausing freezes the field and resuming continues it
  // without replaying the reveal. While paused no frame callback runs, the
  // buffer inputs stop changing, and Skia stops redrawing.
  const clock = useSharedValue(0);
  const frameCallback = useFrameCallback((info) => {
    'worklet';
    clock.value += info.timeSincePreviousFrame ?? 0;
  }, !paused);
  React.useEffect(() => {
    frameCallback.setActive(!paused);
  }, [paused, frameCallback]);
  const particles = useSharedValue<Particle[]>(seeded);

  // Re-seed on resize; the buffer modifier picks it up on its next tick.
  React.useEffect(() => {
    particles.value = seeded;
  }, [seeded, particles]);

  const transforms = useRSXformBuffer(COUNT, (val, i) => {
    'worklet';
    const list = particles.value;
    const p = list[i];
    if (!p) {
      val.set(0, 0, -CELL, -CELL); // park offscreen
      return;
    }

    const now = clock.value;
    const angle = flowAngle(p.x, p.y, now / TIME_SCALE);
    p.x += Math.cos(angle) * SPEED;
    p.y += Math.sin(angle) * SPEED;
    p.life -= 1;

    const gone =
      p.life <= 0 || p.x < -10 || p.x > width + 10 || p.y < -10 || p.y > height + 10;
    if (gone) {
      if (p.edge && edgePoints.length > 0) {
        const k = Math.floor(Math.random() * (edgePoints.length / 2)) * 2;
        p.x = edgePoints[k] + (Math.random() - 0.5) * 3;
        p.y = edgePoints[k + 1] + (Math.random() - 0.5) * 3;
        p.life = EDGE_LIFE_MIN + Math.random() * EDGE_LIFE_RANGE;
      } else {
        p.x = Math.random() * width;
        p.y = Math.random() * height;
        p.life = 100 + Math.random() * 260;
      }
      p.ox = p.x;
      p.oy = p.y;
    }

    if (p.edge) {
      // The mark is only the glow near its outline: bright on the edge, gone by
      // GLOW_DRIFT px away. Cubic ease-in over the first REVEAL_MS.
      const revealRaw = Math.min(1, now / REVEAL_MS);
      const reveal = 1 - Math.pow(1 - revealRaw, 3);
      const dx = p.x - p.ox;
      const dy = p.y - p.oy;
      const fade = clamp01(1 - Math.sqrt(dx * dx + dy * dy) / GLOW_DRIFT);
      const scale = GLOW_SCALE * fade * reveal;
      const half = (CELL * scale) / 2;
      val.set(scale, 0, p.x - half, p.y - half);
      return;
    }

    // Ambient streak, rotated onto the flow direction about the sprite centre.
    const scos = Math.cos(angle) * STREAK_SCALE;
    const ssin = Math.sin(angle) * STREAK_SCALE;
    const a = CELL / 2;
    val.set(scos, ssin, p.x - (scos * a - ssin * a), p.y - (ssin * a + scos * a));
  });

  if (!image || !sprites) return null;

  return (
    <Canvas style={{ flex: 1 }}>
      <Fill color={palette.ink} />
      <Atlas image={image} sprites={sprites} transforms={transforms} blendMode={palette.blendMode} />
    </Canvas>
  );
}

// ── Reduced motion — one static frame of the mark, no clock, no simulation ────
function StaticField({
  skia,
  width,
  height,
  markCenterY,
  palette,
}: {
  skia: SkiaRuntime;
  width: number;
  height: number;
  markCenterY: number;
  palette: Palette;
}) {
  const { Atlas, Canvas, Fill, Skia } = skia;
  const image = useSpriteSheet(skia, palette);
  const [geometry, setGeometry] = React.useState<{
    key: string;
    sprites: SkRect[];
    transforms: SkRSXform[];
  } | null>(null);
  const geoKey = `${width}:${height}:${markCenterY}`;
  React.useEffect(() => {
    const points = buildEdgePoints(skia, width, height, markCenterY);
    const s: SkRect[] = [];
    const t: SkRSXform[] = [];
    const half = (CELL * GLOW_SCALE) / 2;
    for (let i = 0; i < points.length; i += 2) {
      const cell = (i / 2) % 5 < 4 ? CELL_GLOW_ORANGE : CELL_GLOW_WHITE;
      s.push(Skia.XYWHRect(cell * CELL, 0, CELL, CELL));
      t.push(Skia.RSXform(GLOW_SCALE, 0, points[i] - half, points[i + 1] - half));
    }
    setGeometry({ key: geoKey, sprites: s, transforms: t });
    return () => {
      for (const rect of s) (rect as { dispose?: () => void }).dispose?.();
      for (const xform of t) xform.dispose();
    };
  }, [skia, Skia, width, height, markCenterY, geoKey]);
  const activeGeometry = geometry?.key === geoKey ? geometry : null;

  if (!image || !activeGeometry) return null;

  return (
    <Canvas style={{ flex: 1 }}>
      <Fill color={palette.ink} />
      <Atlas
        image={image}
        sprites={activeGeometry.sprites}
        transforms={activeGeometry.transforms}
        blendMode={palette.blendMode}
      />
    </Canvas>
  );
}

/** Lightweight Android backdrop: warm ambient gradient with zero Skia Atlas or frame loop. */
function GradientBackdrop({
  tone,
  palette,
  style,
}: {
  tone: CurrentsTone;
  palette: Palette;
  style?: React.ComponentProps<typeof View>['style'];
}) {
  const accentOrange = THEME.accent[tone].orange;
  const colors = React.useMemo(
    () =>
      [
        withAlpha(accentOrange, tone === 'dark' ? 0.16 : 0.12),
        withAlpha(accentOrange, tone === 'dark' ? 0.04 : 0.03),
        palette.ink,
      ] as const,
    [accentOrange, tone, palette.ink],
  );
  return (
    <View style={[{ flex: 1, backgroundColor: palette.ink }, style]}>
      <LinearGradient
        colors={colors}
        locations={[0, 0.45, 1]}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 1 }}
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
}

type KortixCurrentsProps = {
  style?: React.ComponentProps<typeof View>['style'];
  /** Mark's centre as a fraction of frame height. `0.5` centres it; lower sits higher. */
  markCenterY?: number;
  /** Canvas + particle palette. Pass the resolved color scheme. Defaults to dark. */
  tone?: CurrentsTone;
  /** Freezes the field on its current frame, e.g. while the screen is not focused. */
  paused?: boolean;
};

/**
 * Full-frame flow field with the Kortix mark hidden inside it. Fills its
 * parent — give it a sized container.
 */
export function KortixCurrents({
  style,
  markCenterY = 0.5,
  tone = 'dark',
  paused = false,
}: KortixCurrentsProps) {
  const palette = PALETTES[tone];
  const skia = Platform.OS === 'android' ? null : loadSkia();
  if (!skia) {
    return <GradientBackdrop tone={tone} palette={palette} style={style} />;
  }
  return (
    <SkiaKortixCurrents
      skia={skia}
      style={style}
      markCenterY={markCenterY}
      palette={palette}
      paused={paused}
    />
  );
}

function SkiaKortixCurrents({
  skia,
  style,
  markCenterY,
  palette,
  paused,
}: {
  skia: SkiaRuntime;
  style?: React.ComponentProps<typeof View>['style'];
  markCenterY: number;
  palette: Palette;
  paused: boolean;
}) {
  const [{ width, height }, setSize] = React.useState({ width: 0, height: 0 });
  const [reduceMotion, setReduceMotion] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (alive) setReduceMotion(enabled);
    });
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);

  const onLayout = React.useCallback((e: LayoutChangeEvent) => {
    const { width: w, height: h } = e.nativeEvent.layout;
    setSize((prev) =>
      Math.round(prev.width) === Math.round(w) && Math.round(prev.height) === Math.round(h)
        ? prev
        : { width: w, height: h }
    );
  }, []);

  return (
    <View style={[{ flex: 1, backgroundColor: palette.ink }, style]} onLayout={onLayout}>
      {width > 0 && height > 0 ? (
        reduceMotion ? (
          <StaticField skia={skia} width={width} height={height} markCenterY={markCenterY} palette={palette} />
        ) : (
          <CurrentsField
            skia={skia}
            width={width}
            height={height}
            markCenterY={markCenterY}
            palette={palette}
            paused={paused}
          />
        )
      ) : null}
    </View>
  );
}
