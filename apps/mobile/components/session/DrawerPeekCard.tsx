/**
 * DrawerPeekCard — the project page as a card while the project drawer opens.
 * It wraps the `Drawer`'s children in `ProjectScreen`.
 *
 * `react-native-drawer-layout` (`drawerType="back"`) keeps the sidebar still
 * and moves the page over it by the drawer width. This card adds, from the
 * drawer's progress on the UI thread (`peekCardFrame`, `lib/ui/drawer-layout.ts`):
 * - corner radius 55pt (iOS) / 28pt (Android), the display corners, as soon
 *   as the card leaves rest (0 at rest). A step, not a ramp: a radius that
 *   changes every frame re-rasterizes the clip of a full-screen view on every
 *   frame of the drawer's travel.
 * - a veil over the open card, 0 → 50%: in light mode it fades toward the page
 *   surface so the card stays light beside the sidebar; in OLED dark mode it
 *   fades toward the elevated card surface (`THEME.dark.card`) so the peek card
 *   lifts crisply off the `#000000` sidebar while staying pure `#000000` at rest.
 * - a crisp border edge in the border token (`THEME.dark.border` at 1pt on OLED
 *   dark, hairline in light). No drop shadow: a shadow strip read as a grey
 *   band beside the sidebar (Jay, 2026-12-21); the edge alone separates them.
 * The card keeps its full size: a scaled card left a gap beside the sidebar.
 */
import * as React from 'react';
import { Platform, StyleSheet, View, type ViewProps } from 'react-native';
import { useDrawerProgress } from 'react-native-drawer-layout';
import Animated, { useAnimatedProps, useAnimatedStyle, useDerivedValue } from 'react-native-reanimated';
import { useColorScheme } from 'nativewind';

import { PEEK_CARD_RADIUS, SIDEBAR_DIM, peekCardFrame, sidebarDim } from '@/lib/ui/drawer-layout';
import { THEME } from '@/lib/utils/theme';

const RADIUS = Platform.OS === 'ios' ? PEEK_CARD_RADIUS.ios : PEEK_CARD_RADIUS.android;

/**
 * Android drawer wrapper: avoids toggling full-screen `boxShadow` and rounded
 * `overflow: 'hidden'` clipping on the live `Stack` (which causes a frame-1
 * GPU/RenderNode hitch on open/close). Caches the card into a hardware texture
 * only while sliding (`renderToHardwareTextureAndroid`) and drops it when
 * settled so normal scrolling pays zero offscreen passes.
 */
function AndroidDrawerPeekCard({ children }: { children: React.ReactNode }) {
  const progress = useDrawerProgress();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const surface = isDark ? THEME.dark.background : THEME.light.background;
  const veilColor = isDark ? THEME.dark.card : THEME.light.background;
  const edge = isDark ? THEME.dark.border : THEME.light.border;
  const edgeWidth = isDark ? 1 : StyleSheet.hairlineWidth;

  const sliding = useDerivedValue(() => progress.value > 0.001 && progress.value < 0.999);
  const cardProps = useAnimatedProps<ViewProps>(() => ({
    renderToHardwareTextureAndroid: sliding.value,
  }));
  const veilStyle = useAnimatedStyle(() => ({
    opacity: peekCardFrame(progress.value, 0).veil,
  }));
  const edgeStyle = useAnimatedStyle(() => ({
    opacity: Math.min(1, progress.value * 4),
  }));

  return (
    <Animated.View animatedProps={cardProps} style={[styles.androidCard, { backgroundColor: surface }]}>
      {children}
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: veilColor }, veilStyle]}
      />
      <Animated.View
        pointerEvents="none"
        style={[styles.androidEdge, { width: edgeWidth, backgroundColor: edge }, edgeStyle]}
      />
    </Animated.View>
  );
}

function IosDrawerPeekCard({ children }: { children: React.ReactNode }) {
  const progress = useDrawerProgress();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  // The page surface: the card's own fill, so the rounded corners never show
  // a transparent screen while the page under it draws nothing yet.
  const surface = isDark ? THEME.dark.background : THEME.light.background;
  // On OLED dark (#000000), tint the open peek veil with the elevated card
  // surface so the card reads cleanly above the #000000 sidebar.
  const veilColor = isDark ? THEME.dark.card : THEME.light.background;
  const edge = isDark ? THEME.dark.border : THEME.light.border;
  const edgeWidth = isDark ? 1 : StyleSheet.hairlineWidth;

  // The radius steps from 0 (at rest) to RADIUS on the UI thread. A derived
  // value notifies only when its value changes, so the radius style updates
  // twice per drawer travel (leave rest, return to it), not every frame.
  const radius = useDerivedValue(() => (progress.value > 0 ? RADIUS : 0));
  const radiusStyle = useAnimatedStyle(() => ({ borderRadius: radius.value }));
  const veilStyle = useAnimatedStyle(() => ({
    opacity: peekCardFrame(progress.value, RADIUS).veil,
  }));
  // The edge appears as soon as the card moves (a closed page has no edge).
  // Opacity only: its radius is the stepped one above.
  const edgeStyle = useAnimatedStyle(() => ({ opacity: Math.min(1, progress.value * 4) }));

  return (
    <View style={styles.card}>
      <Animated.View style={[styles.clip, { backgroundColor: surface }, radiusStyle]}>
        {children}
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: veilColor }, veilStyle]} />
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          styles.iosEdge,
          { borderWidth: edgeWidth, borderColor: edge },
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
  // No fill or overflow clip: the corners outside `clip` show the sidebar surface.
  card: { flex: 1 },
  clip: { flex: 1, overflow: 'hidden', borderCurve: 'continuous' },
  iosEdge: { borderCurve: 'continuous' },
  androidCard: { flex: 1 },
  androidEdge: { position: 'absolute', top: 0, bottom: 0, left: 0 },
  sidebar: { flex: 1 },
  dim: { backgroundColor: THEME.dark.primaryForeground },
});

/**
 * DrawerSidebarDim — the sidebar under the card. It wraps the drawer content
 * in `ProjectScreen`. A dark layer over the sidebar fades from `SIDEBAR_DIM`
 * (card fully over it) to 0 (drawer open), so the sidebar reads as the layer
 * BEHIND the page. It takes no touches, and it is transparent whenever the
 * drawer is open, so the sidebar is never dimmed while someone uses it.
 */
function AndroidDrawerSidebarDim({ children }: { children: React.ReactNode }) {
  const progress = useDrawerProgress();
  const { colorScheme } = useColorScheme();
  const max = colorScheme === 'dark' ? SIDEBAR_DIM.dark : SIDEBAR_DIM.light;
  // No dependency array: on native, Reanimated tracks the closure (`max`) itself.
  const dimStyle = useAnimatedStyle(() => ({ opacity: sidebarDim(progress.value, max) }));
  // Hide the closed drawer from Android GPU overdraw behind the full-screen page.
  const visible = useDerivedValue(() => (progress.value > 0.001 ? 1 : 0));
  const visibilityStyle = useAnimatedStyle(() => ({ opacity: visible.value }));

  return (
    <Animated.View style={[styles.sidebar, visibilityStyle]}>
      {children}
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.dim, dimStyle]} />
    </Animated.View>
  );
}

function IosDrawerSidebarDim({ children }: { children: React.ReactNode }) {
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

export function DrawerSidebarDim({ children }: { children: React.ReactNode }) {
  if (Platform.OS === 'android') return <AndroidDrawerSidebarDim>{children}</AndroidDrawerSidebarDim>;
  return <IosDrawerSidebarDim>{children}</IosDrawerSidebarDim>;
}

/** The surface behind the card: the sidebar's own, so the card's corners show it. */
export function useDrawerBackdropColor(): string {
  const { colorScheme } = useColorScheme();
  return colorScheme === 'dark' ? THEME.dark.chromeBackground : THEME.light.chromeBackground;
}
