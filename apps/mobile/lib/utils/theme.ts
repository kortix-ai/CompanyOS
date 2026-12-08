import { DarkTheme, DefaultTheme, type Theme } from 'expo-router/react-navigation';

import { parseHsl } from './hsl';

/**
 * Adds an alpha channel to a THEME `hsl(H S% L%)` string, producing the
 * legacy comma form `hsla(H, S%, L%, alpha)`.
 *
 * It MUST be the comma form. React Native's color parser
 * (`@react-native/normalize-colors`) accepts space-separated `hsl(H S% L%)`
 * but REJECTS the CSS Color Level 4 slash-alpha syntax
 * `hsl(H S% L% / A)` — `normalizeColor()` returns null and the style is
 * dropped, so the element renders fully transparent with no error and no
 * warning. An earlier version of this function emitted the slash form; every
 * translucent surface in the app silently rendered nothing.
 * `lib/utils/theme.test.ts` pins this against the real parser.
 *
 * The single home for this — callers that need a translucent THEME/accent
 * color import it from here instead of reimplementing it locally.
 * `lib/theme-colors.ts` re-exports it for its existing internal callers.
 */
export function withAlpha(hslColor: string, alpha: number): string {
  const { h, s, l } = parseHsl(hslColor, 'withAlpha');
  return `hsla(${h}, ${s}%, ${l}%, ${alpha})`;
}

/**
 * Converts a THEME `hsl(H S% L%)` string to `#rrggbb`, or `#rrggbbaa` when
 * `alpha` (0–1) is given — the native equivalent of `withAlpha`.
 *
 * For native renderers that cannot read hsl: `@expo/ui` SwiftUI modifiers
 * (`background`, `tint`, …) decode colours natively and drop both
 * `hsl(...)` and UIKit semantic names like `secondarySystemFill` without an
 * error — the view just renders unfilled (seen on PlatformButton). The token
 * stays the source; this only changes its notation.
 */
export function toHexColor(hslColor: string, alpha?: number): string {
  const parts = parseHsl(hslColor, 'toHexColor');
  if (alpha !== undefined && !(alpha >= 0 && alpha <= 1)) {
    throw new Error(`toHexColor expects alpha between 0 and 1, received: ${alpha}`);
  }
  const h = Number(parts.h) / 360;
  const s = Number(parts.s) / 100;
  const l = Number(parts.l) / 100;

  const hueToChannel = (p: number, q: number, tIn: number) => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };

  let r = l;
  let g = l;
  let b = l;
  if (s !== 0) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hueToChannel(p, q, h + 1 / 3);
    g = hueToChannel(p, q, h);
    b = hueToChannel(p, q, h - 1 / 3);
  }

  const channel = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${channel(r)}${channel(g)}${channel(b)}${alpha === undefined ? '' : channel(alpha)}`;
}


/**
 * Every value here is a transcription of the matching token in global.css:
 * the effective value, which is the Jellybeans Light / Jellybeans block after
 * the generated one wherever that block declares the token.
 * global.css is the single source of color.
 * Do not introduce a value that has no token. Do not write a hex literal.
 * Verified against global.css by lib/utils/theme.test.ts, which reads
 * global.css at runtime and fails if either side drifts.
 */
export const THEME = {
  light: {
    background: 'hsl(0 0% 95.7%)', // --background
    foreground: 'hsl(0 0% 14.9%)', // --foreground
    card: 'hsl(0 0% 92.5%)', // --card
    cardForeground: 'hsl(0 0% 14.9%)', // --card-foreground
    popover: 'hsl(0 0% 98.8%)', // --popover
    popoverForeground: 'hsl(0 0% 14.9%)', // --popover-foreground
    primary: 'hsl(0 0% 14.9%)', // --primary
    primaryForeground: 'hsl(0 0% 95.7%)', // --primary-foreground
    secondary: 'hsl(0 0% 89%)', // --secondary
    secondaryForeground: 'hsl(0 0% 14.9%)', // --secondary-foreground
    muted: 'hsl(0 0% 89%)', // --muted
    mutedForeground: 'hsl(0 0% 36.1%)', // --muted-foreground
    accent: 'hsl(0 0% 91%)', // --accent
    accentForeground: 'hsl(0 0% 14.9%)', // --accent-foreground
    destructive: 'hsl(357.6 49.6% 51%)', // --destructive
    destructiveForeground: 'hsl(0 0% 98.4%)', // --destructive-foreground
    border: 'hsl(0 0% 84.7%)', // --border
    input: 'hsl(0 0% 89%)', // --input
    ring: 'hsl(204.2 51.2% 41.8%)', // --ring
    pane: 'hsl(0 0% 95.7%)', // --pane
    surface: 'hsl(0 0% 98.8%)', // --surface
    hover: 'hsla(0, 0%, 14.9%, 0.045)', // --hover
    active: 'hsla(0, 0%, 14.9%, 0.075)', // --active
    focusRing: 'hsl(204.2 51.2% 41.8%)', // --focus-ring (= var(--ring))
    chromeBackground: 'hsl(0 0% 95.7%)', // --chrome-background (= var(--sidebar))
    foregroundStrong: 'hsl(0 0% 14.9%)', // --foreground-strong (= var(--foreground))
    foregroundWeak: 'hsl(0 0% 36.1%)', // --foreground-weak (= var(--muted-foreground))
    sidebar: 'hsl(0 0% 95.7%)', // --sidebar
    sidebarForeground: 'hsl(0 0% 14.9%)', // --sidebar-foreground
    sidebarPrimary: 'hsl(204.2 51.2% 41.8%)', // --sidebar-primary
    sidebarPrimaryForeground: 'hsl(0 0% 100%)', // --sidebar-primary-foreground
    sidebarAccent: 'hsl(0 0% 89%)', // --sidebar-accent
    sidebarAccentForeground: 'hsl(0 0% 14.9%)', // --sidebar-accent-foreground
    sidebarBorder: 'hsl(0 0% 84.7%)', // --sidebar-border
    sidebarRing: 'hsl(204.2 51.2% 41.8%)', // --sidebar-ring
    success: 'hsl(92.9 40.3% 35.5%)', // --success
    warning: 'hsl(30.1 100% 41%)', // --warning
    radius: '0.625rem', // --radius
  },
  dark: {
    background: 'hsl(0 0% 7.1%)', // --background
    foreground: 'hsl(0 0% 87.1%)', // --foreground
    card: 'hsl(0 0% 9.4%)', // --card
    cardForeground: 'hsl(0 0% 87.1%)', // --card-foreground
    popover: 'hsl(0 0% 10.6%)', // --popover
    popoverForeground: 'hsl(0 0% 87.1%)', // --popover-foreground
    primary: 'hsl(0 0% 87.1%)', // --primary
    primaryForeground: 'hsl(0 0% 7.1%)', // --primary-foreground
    secondary: 'hsl(0 0% 14.1%)', // --secondary
    secondaryForeground: 'hsl(0 0% 87.1%)', // --secondary-foreground
    muted: 'hsl(0 0% 14.1%)', // --muted
    mutedForeground: 'hsl(0 0% 58.4%)', // --muted-foreground
    accent: 'hsl(0 0% 12.9%)', // --accent
    accentForeground: 'hsl(0 0% 87.1%)', // --accent-foreground
    destructive: 'hsl(0 65.7% 66.9%)', // --destructive
    destructiveForeground: 'hsl(0 0% 7.1%)', // --destructive-foreground
    border: 'hsl(0 0% 16.9%)', // --border
    input: 'hsl(0 0% 14.1%)', // --input
    ring: 'hsl(206.1 49.6% 72.7%)', // --ring
    pane: 'hsl(0 0% 7.1%)', // --pane
    surface: 'hsl(0 0% 10.6%)', // --surface
    hover: 'hsla(0, 0%, 87.1%, 0.06)', // --hover
    active: 'hsla(0, 0%, 87.1%, 0.1)', // --active
    focusRing: 'hsl(206.1 49.6% 72.7%)', // --focus-ring (= var(--ring))
    chromeBackground: 'hsl(0 0% 7.1%)', // --chrome-background (= var(--sidebar))
    foregroundStrong: 'hsl(0 0% 87.1%)', // --foreground-strong (= var(--foreground))
    foregroundWeak: 'hsl(0 0% 58.4%)', // --foreground-weak (= var(--muted-foreground))
    sidebar: 'hsl(0 0% 7.1%)', // --sidebar
    sidebarForeground: 'hsl(0 0% 87.1%)', // --sidebar-foreground
    sidebarPrimary: 'hsl(206.1 49.6% 72.7%)', // --sidebar-primary
    sidebarPrimaryForeground: 'hsl(0 0% 7.1%)', // --sidebar-primary-foreground
    sidebarAccent: 'hsl(0 0% 14.1%)', // --sidebar-accent
    sidebarAccentForeground: 'hsl(0 0% 87.1%)', // --sidebar-accent-foreground
    sidebarBorder: 'hsl(0 0% 16.9%)', // --sidebar-border
    sidebarRing: 'hsl(206.1 49.6% 72.7%)', // --sidebar-ring
    success: 'hsl(94.7 31.4% 60%)', // --success
    warning: 'hsl(26 100% 68.8%)', // --warning
    radius: '0.625rem', // --radius
  },
  /**
   * Brand accents, per theme (J-7): light takes the contrast-safe values,
   * dark keeps the brighter ones. Read as `THEME.accent[tone].green` with
   * `useTone()`, never `THEME.light.accent` / `THEME.dark.accent` (those keys
   * are the unrelated semantic `--accent` token above).
   */
  accent: {
    light: {
      blue: 'hsl(204.2 51.2% 41.8%)', // --kortix-blue
      yellow: 'hsl(34.6 96.9% 38.2%)', // --kortix-yellow
      orange: 'hsl(30.1 100% 41%)', // --kortix-orange
      green: 'hsl(92.9 40.3% 35.5%)', // --kortix-green
      purple: 'hsl(276 31.7% 49.4%)', // --kortix-purple
      red: 'hsl(357.6 49.6% 51%)', // --kortix-red
    },
    dark: {
      blue: 'hsl(206.1 49.6% 72.7%)', // --kortix-blue
      yellow: 'hsl(28.6 100% 74.1%)', // --kortix-yellow
      orange: 'hsl(26 100% 68.8%)', // --kortix-orange
      green: 'hsl(94.7 31.4% 60%)', // --kortix-green
      purple: 'hsl(274.1 85.3% 86.7%)', // --kortix-purple
      red: 'hsl(0 65.7% 66.9%)', // --kortix-red
    },
  },
  /**
   * The data-viz ramp, `--chart-1..5` (index 0 is `--chart-1`). Theme-invariant:
   * global.css declares each step identical in both scopes.
   * Charts only; `components/genui/components/charts.tsx` picks the order.
   */
  chart: [
    'hsl(47 100% 59.4%)', // --chart-1
    'hsl(36.4 100% 49.8%)', // --chart-2
    'hsl(30.1 100% 44.1%)', // --chart-3
    'hsl(24.7 100% 36.7%)', // --chart-4
    'hsl(23.8 100% 29.6%)', // --chart-5
  ],
} as const;

/**
 * Motion tokens — a transcription of apps/web/src/app/globals.css
 * `--duration-*` / `--ease-*`, pinned by lib/utils/theme.test.ts.
 *
 * React Native cannot read CSS variables for animation timing, so these are
 * plain numbers. Durations are milliseconds. Easings are cubic-bezier control
 * points `[x1, y1, x2, y2]`; spread them into Reanimated:
 * `withTiming(v, { duration: MOTION.duration.normal, easing: Easing.bezier(...MOTION.easing.default) })`.
 */
export const MOTION = {
  duration: {
    fast: 100, // --duration-fast
    normal: 150, // --duration-normal
    moderate: 200, // --duration-moderate
    slow: 300, // --duration-slow
    slower: 500, // --duration-slower
  },
  easing: {
    default: [0.2, 0, 0, 1], // --ease-default
    in: [0.4, 0, 1, 1], // --ease-in
    out: [0, 0, 0.2, 1], // --ease-out
    inOut: [0.4, 0, 0.2, 1], // --ease-in-out
  },
} as const satisfies {
  duration: Record<string, number>;
  easing: Record<string, readonly [number, number, number, number]>;
};

/**
 * React Navigation chrome (headers, tab bars, etc.). Derived from THEME —
 * never restate a color literal here. `...DefaultTheme` / `...DarkTheme`
 * supply the non-color `fonts` contract React Navigation's `Theme` type
 * requires; `colors` is fully overridden from THEME so no untokened value
 * (e.g. the RN-default iOS blue) survives the spread.
 */
export const NAV_THEME: Record<'light' | 'dark', Theme> = {
  light: {
    ...DefaultTheme,
    colors: {
      background: THEME.light.background,
      border: THEME.light.border,
      card: THEME.light.card,
      notification: THEME.light.destructive,
      primary: THEME.light.primary,
      text: THEME.light.foreground,
    },
  },
  dark: {
    ...DarkTheme,
    colors: {
      background: THEME.dark.background,
      border: THEME.dark.border,
      card: THEME.dark.card,
      notification: THEME.dark.destructive,
      primary: THEME.dark.primary,
      text: THEME.dark.foreground,
    },
  },
};
