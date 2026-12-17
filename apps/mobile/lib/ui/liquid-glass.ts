/**
 * When a surface may draw iOS 26 Liquid Glass (KRTX-2928).
 *
 * Glass is drawn by UIKit's `UIGlassEffect`, through `expo-glass-effect`
 * (`components/kortix/liquid-glass.tsx`). Three conditions:
 * - iOS. Android keeps its current surface.
 * - iOS 26 or later. Before 26 there is no `UIGlassEffect`, so an older iOS
 *   must keep the opaque surface instead of an empty capsule.
 * - The running binary has the `ExpoGlassEffect` native module and reports
 *   both `isGlassEffectAPIAvailable()` and `isLiquidGlassAvailable()`.
 *   `runtimeVersion` is a fixed string, so an OTA update can reach a binary
 *   built without it.
 *
 * Pure (no React Native import), so bun test loads it.
 */
import { parseHsl } from '@/lib/utils/hsl';

export function supportsLiquidGlass(os: string, version: string | number, hasExpoUI: boolean): boolean {
  if (os !== 'ios' || !hasExpoUI) return false;
  const major = Number.parseInt(String(version), 10);
  return Number.isFinite(major) && major >= 26;
}

export interface LiquidGlassRuntimeModule {
  isGlassEffectAPIAvailable?: () => boolean;
  isLiquidGlassAvailable?: () => boolean;
}

/**
 * Checks the runtime availability guards exported by `expo-glass-effect`.
 * Requires `isGlassEffectAPIAvailable()` to be true, and also requires
 * `isLiquidGlassAvailable()` to be true whenever the binary exports it.
 */
export function hasLiquidGlassRuntime(mod: LiquidGlassRuntimeModule | null | undefined): boolean {
  if (!mod || typeof mod.isGlassEffectAPIAvailable !== 'function') return false;
  try {
    if (!mod.isGlassEffectAPIAvailable()) return false;
    if (typeof mod.isLiquidGlassAvailable === 'function' && !mod.isLiquidGlassAvailable()) return false;
    return true;
  } catch {
    return false;
  }
}

/** Maximum alpha applied to a tinted Liquid Glass surface so refraction survives. */
export const DEFAULT_GLASS_TINT_ALPHA = 0.78;

const COMMA_HSL = /^hsl\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*\)$/i;
const COMMA_HSLA = /^hsla\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*,\s*([\d.]+)\s*\)$/i;
const RGB = /^rgb\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i;
const RGBA = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i;
const HEX3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i;
const HEX6 = /^#([0-9a-f]{6})$/i;
const HEX8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i;

function clampAlpha(value: number, maxAlpha: number): number {
  if (!Number.isFinite(value)) return maxAlpha;
  return Math.max(0, Math.min(value, maxAlpha));
}

function alphaHexByte(alpha: number): string {
  return Math.round(clampAlpha(alpha, 1) * 255)
    .toString(16)
    .padStart(2, '0');
}

/**
 * Ensures a `tintColor` passed to `GlassView` is never opaque (`alpha = 1.0`),
 * which turns Apple Liquid Glass into flat chalk/charcoal. Opaque colors get
 * `maxAlpha` (default `0.78`); translucent colors with alpha > `maxAlpha` are
 * clamped to `maxAlpha`; already-softer tints keep their alpha.
 */
export function translucentGlassTint(
  tintColor: string | undefined,
  maxAlpha: number = DEFAULT_GLASS_TINT_ALPHA,
): string | undefined {
  if (!tintColor) return undefined;
  const trimmed = tintColor.trim();
  if (!trimmed) return undefined;

  // THEME space-separated `hsl(H S% L%)` -> comma `hsla(H, S%, L%, alpha)` (RN-safe).
  if (/^hsl\(\s*[\d.]+\s+[\d.]+%\s+[\d.]+%\s*\)$/i.test(trimmed)) {
    const { h, s, l } = parseHsl(trimmed, 'translucentGlassTint');
    return `hsla(${h}, ${s}%, ${l}%, ${maxAlpha})`;
  }

  const commaHsl = COMMA_HSL.exec(trimmed);
  if (commaHsl) {
    return `hsla(${commaHsl[1]}, ${commaHsl[2]}%, ${commaHsl[3]}%, ${maxAlpha})`;
  }

  const commaHsla = COMMA_HSLA.exec(trimmed);
  if (commaHsla) {
    const a = clampAlpha(Number(commaHsla[4]), maxAlpha);
    return `hsla(${commaHsla[1]}, ${commaHsla[2]}%, ${commaHsla[3]}%, ${a})`;
  }

  const rgb = RGB.exec(trimmed);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${maxAlpha})`;
  }

  const rgba = RGBA.exec(trimmed);
  if (rgba) {
    const a = clampAlpha(Number(rgba[4]), maxAlpha);
    return `rgba(${rgba[1]}, ${rgba[2]}, ${rgba[3]}, ${a})`;
  }

  const hex3 = HEX3.exec(trimmed);
  if (hex3) {
    const expanded = `${hex3[1]}${hex3[1]}${hex3[2]}${hex3[2]}${hex3[3]}${hex3[3]}`;
    return `#${expanded}${alphaHexByte(maxAlpha)}`;
  }

  const hex6 = HEX6.exec(trimmed);
  if (hex6) {
    return `#${hex6[1]}${alphaHexByte(maxAlpha)}`;
  }

  const hex8 = HEX8.exec(trimmed);
  if (hex8) {
    const existing = Number.parseInt(hex8[2], 16) / 255;
    return `#${hex8[1]}${alphaHexByte(clampAlpha(existing, maxAlpha))}`;
  }

  return trimmed;
}
