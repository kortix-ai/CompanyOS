/**
 * DrawerPeekCard — the project page as a card while the project drawer opens
 * (the Claude / ChatGPT iOS sidebar; Jay, 2026-11-11). It wraps the
 * `Drawer`'s children in `ProjectScreen`.
 *
 * `react-native-drawer-layout` (`drawerType="back"`) keeps the sidebar still
 * and moves the page over it by the drawer width (Jay, 2026-11-15: with
 * "slide" the sidebar and page moved as one flat sheet). This card adds,
 * from the drawer's progress on the UI thread (`peekCardFrame`,
 * `lib/ui/drawer-layout.ts`):
 * - corner radius 44pt (iOS) / 28pt (Android), the display corners, as soon
 *   as the card leaves rest (0 at rest). A step, not a ramp: a radius that
 *   changes every frame re-rasterizes the clip of a full-screen view on every
 *   frame of the drawer's travel.
 * - a veil of the page's own colour, 0 → 50%: the content fades toward the
 *   surface, so the card stays light beside the sidebar (never an ink dim,
 *   which turned it grey)
 * - a hairline edge in the border token, and a lightweight 14pt left-edge
 *   gradient drop-shadow strip (never a full-screen 3x Retina `boxShadow`
 *   offscreen pass on frame 1).
 * The card keeps its full size: a scaled card left a gap beside the sidebar.
 */
import * as React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useDrawerProgress } from 'react-native-drawer-layout';
import Animated, { useAnimatedStyle, useDerivedValue } from 'react-native-reanimated';
import { useColorScheme } from 'nativewind';

import { PEEK_CARD_RADIUS, SIDEBAR_DIM, peekCardFrame, sidebarDim } from '@/lib/ui/drawer-layout';
import { THEME, withAlpha } from '@/lib/utils/theme';

const RADIUS = Platform.OS === 'ios' ? PEEK_CARD_RADIUS.ios : PEEK_CARD_RADIUS.android;
const SHADOW_STRIP_WIDTH = 14;
const SHADOW_STRIP_COLORS = [
  withAlpha(THEME.dark.primaryForeground, 0),
  withAlpha(THEME.dark.primaryForeground, 0.08),
] as const;
const SHADOW_STRIP_START = { x: 0, y: 0.5 } as const;
const SHADOW_STRIP_END = { x: 1, y: 0.5 } as const;

/**
 * Android drawer wrapper: avoids toggling full-screen `boxShadow` and rounded
 * `overflow: 'hidden'` clipping on the live `Stack` (which causes a frame-1
 * GPU/RenderNode hitch on open/close). Renders a clean left hairline edge and
 * smooth UI-thread scrim veil instead.
 */
function AndroidDrawerPeekCard({ children }: { children: React.ReactNode }) {
  const progress = useDrawerProgress();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const surface = isDark ? THEME.dark.background : THEME.light.background;
  const edge = isDark ? THEME.dark.border : THEME.light.border;

  const veilStyle = useAnimatedStyle(() => ({
    opacity: peekCardFrame(progress.value, 0).veil,
  }));
  const edgeStyle = useAnimatedStyle(() => ({
    opacity: Math.min(1, progress.value * 4),
  }));

  return (
    <View style={[styles.androidCard, { backgroundColor: surface }]}>
      {children}
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: surface }, veilStyle]}
      />
      <Animated.View
        pointerEvents="none"
        style={[styles.androidEdge, { backgroundColor: edge }, edgeStyle]}
      />
    </View>
  );
}

function IosDrawerPeekCard({ children }: { children: React.ReactNode }) {
  const progress = useDrawerProgress();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  // The page surface: the card's own fill, so the rounded corners never show
  // a transparent screen while the page under it draws nothing yet.
  const surface = isDark ? THEME.dark.background : THEME.light.background;
  const edge = isDark ? THEME.dark.border : THEME.light.border;

  // The radius steps from 0 (at rest) to RADIUS on the UI thread. A derived
  // value notifies only when its value changes, so the radius style updates
  // twice per drawer travel (leave rest, return to it), not every frame.
  const radius = useDerivedValue(() => (progress.value > 0 ? RADIUS : 0));
  const radiusStyle = useAnimatedStyle(() => ({ borderRadius: radius.value }));
  const shadowStripStyle = useAnimatedStyle(() => ({
    opacity: Math.min(1, Math.max(0, progress.value)),
  }));
  const veilStyle = useAnimatedStyle(() => ({
    opacity: peekCardFrame(progress.value, RADIUS).veil,
  }));
  // The edge appears as soon as the card moves (a closed page has no edge).
  // Opacity only: its radius is the stepped one above.
  const edgeStyle = useAnimatedStyle(() => ({ opacity: Math.min(1, progress.value * 4) }));

  return (
    <View style={styles.card}>
      <Animated.View pointerEvents="none" style={[styles.iosShadowStrip, shadowStripStyle]}>
        <LinearGradient
          colors={SHADOW_STRIP_COLORS}
          start={SHADOW_STRIP_START}
          end={SHADOW_STRIP_END}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>
      <Animated.View style={[styles.clip, { backgroundColor: surface }, radiusStyle]}>
        {children}
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: surface }, veilStyle]} />
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          styles.iosEdge,
          { borderWidth: StyleSheet.hairlineWidth, borderColor: edge },
          radiusStyle,
          edgeStyle,
        ]}
      />
    </View>
  );
}

export function DrawerPeekCard({ children }: { children: React.ReactNode }) {
  if (Platform.OS === 'android') return <AndroidDrawerPeekCard>{children}</AndroidDrawerPeekCard>;
  return <IosDrawerPeekCard>{children}</IosDrawerPeekCard>;
}

const styles = StyleSheet.create({
  // No fill or overflow clip: the corners outside `clip` show the sidebar
  // surface and the 14pt left-edge drop-shadow strip extends cleanly to -14pt.
  card: { flex: 1 },
  clip: { flex: 1, overflow: 'hidden', borderCurve: 'continuous' },
  iosEdge: { borderCurve: 'continuous' },
  iosShadowStrip: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: -SHADOW_STRIP_WIDTH,
    width: SHADOW_STRIP_WIDTH,
  },
  androidCard: { flex: 1 },
  androidEdge: { position: 'absolute', top: 0, bottom: 0, left: 0, width: StyleSheet.hairlineWidth },
  sidebar: { flex: 1 },
  dim: { backgroundColor: THEME.dark.primaryForeground },
});

/**
 * DrawerSidebarDim — the sidebar under the card (Claude iOS). It wraps the
 * drawer content in `ProjectScreen`. A dark layer over the sidebar fades
 * from `SIDEBAR_DIM` (card fully over it) to 0 (drawer open), so the sidebar
 * reads as the layer BEHIND the page. It takes no touches, and it is
 * transparent whenever the drawer is open, so the sidebar is never dimmed
 * while someone uses it.
 */
export function DrawerSidebarDim({ children }: { children: React.ReactNode }) {
  const progress = useDrawerProgress();
  const { colorScheme } = useColorScheme();
  const max = colorScheme === 'dark' ? SIDEBAR_DIM.dark : SIDEBAR_DIM.light;
  // No dependency array: on native, Reanimated tracks the closure (`max`) itself.
  const dimStyle = useAnimatedStyle(() => ({ opacity: sidebarDim(progress.value, max) }));

  return (
    <Animated.View style={styles.sidebar}>
      {children}
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.dim, dimStyle]} />
    </Animated.View>
  );
}

/** The surface behind the card: the sidebar's own, so the card's corners show it. */
export function useDrawerBackdropColor(): string {
  const { colorScheme } = useColorScheme();
  return colorScheme === 'dark' ? THEME.dark.chromeBackground : THEME.light.chromeBackground;
}
