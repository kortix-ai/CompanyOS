/**
 * LiquidGlass — the iOS 26 system Liquid Glass material, wrapped around the
 * control it belongs to.
 *
 * Native: `expo-glass-effect` `GlassView` is a UIKit `UIVisualEffectView`
 * with a `UIGlassEffect`. The React Native children mount inside the effect
 * view's `contentView`, so a touch on the button is a touch on the glass.
 * With `interactive` (the default), `UIGlassEffect.isInteractive` lets the
 * system run its own press response.
 *
 * `GlassGroup` wraps `expo-glass-effect` `GlassContainer` (`UIGlassContainerEffect`)
 * so neighbouring glass elements share a sampling context and merge cleanly.
 *
 * Where `useLiquidGlassAvailable()` is false (Android, iOS before 26, a binary
 * without `ExpoGlassEffect`, or iOS Reduce Transparency enabled), `LiquidGlass`
 * returns its children unchanged and the caller keeps its opaque surface.
 *
 * Shape: pass `radius` for a fixed corner radius (e.g. `22` for 44pt, `20` for
 * 40pt, `28` for 56pt, `30` for 60pt, `24` for the composer) to avoid an
 * `onLayout` radius flash. Omit `radius` for a measured capsule.
 */
import * as React from 'react';
import {
  AccessibilityInfo,
  Platform,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { useColorScheme } from 'nativewind';

import { GlassButtonContext, type GlassButtonContent } from '@/components/kortix/glass-button-context';
import { hasLiquidGlassRuntime, supportsLiquidGlass, translucentGlassTint } from '@/lib/ui/liquid-glass';

type GlassEffectModule = typeof import('expo-glass-effect');

// `require` only when the native module is in the binary: `GlassView`
// resolves its native view manager when the JS module loads.
const glassModule: GlassEffectModule | null =
  Platform.OS === 'ios' && requireOptionalNativeModule('ExpoGlassEffect') != null
    ? require('expo-glass-effect')
    : null;

/**
 * Static runtime capability check: iOS 26+ with `ExpoGlassEffect` present and
 * both `isGlassEffectAPIAvailable()` and `isLiquidGlassAvailable()` true.
 * Prefer `useLiquidGlassAvailable()` in components so Reduce Transparency
 * cleanly falls back to opaque surfaces.
 */
export const LIQUID_GLASS_AVAILABLE =
  supportsLiquidGlass(Platform.OS, Platform.Version, glassModule != null) && hasLiquidGlassRuntime(glassModule);

// Shared Reduce Transparency subscription (one native listener for the whole app).
let reduceTransparencyEnabled = false;
const reduceTransparencyListeners = new Set<() => void>();
let reduceTransparencySub: { remove?: () => void } | null = null;
let reduceTransparencyActive = false;

function notifyReduceTransparency(next: boolean) {
  if (reduceTransparencyEnabled === next) return;
  reduceTransparencyEnabled = next;
  for (const listener of reduceTransparencyListeners) listener();
}

function subscribeReduceTransparency(listener: () => void): () => void {
  if (!LIQUID_GLASS_AVAILABLE) return () => {};
  reduceTransparencyListeners.add(listener);
  if (!reduceTransparencyActive) {
    reduceTransparencyActive = true;
    if (typeof AccessibilityInfo?.isReduceTransparencyEnabled === 'function') {
      Promise.resolve(AccessibilityInfo.isReduceTransparencyEnabled())
        .then((enabled) => {
          if (reduceTransparencyActive) notifyReduceTransparency(Boolean(enabled));
        })
        .catch(() => {});
    }
    if (typeof AccessibilityInfo?.addEventListener === 'function') {
      reduceTransparencySub = AccessibilityInfo.addEventListener(
        'reduceTransparencyChanged',
        (enabled: boolean) => {
          notifyReduceTransparency(Boolean(enabled));
        },
      );
    }
  }
  return () => {
    reduceTransparencyListeners.delete(listener);
    if (reduceTransparencyListeners.size === 0) {
      reduceTransparencyActive = false;
      reduceTransparencySub?.remove?.();
      reduceTransparencySub = null;
      reduceTransparencyEnabled = false;
    }
  };
}

function getReduceTransparencySnapshot(): boolean {
  return LIQUID_GLASS_AVAILABLE ? reduceTransparencyEnabled : false;
}

function getServerReduceTransparencySnapshot(): boolean {
  return false;
}

/**
 * Reactive Liquid Glass availability: true on iOS 26+ with `ExpoGlassEffect`
 * AND while iOS Reduce Transparency is off.
 */
export function useLiquidGlassAvailable(): boolean {
  const reduceTransparency = React.useSyncExternalStore(
    subscribeReduceTransparency,
    getReduceTransparencySnapshot,
    getServerReduceTransparencySnapshot,
  );
  return LIQUID_GLASS_AVAILABLE && !reduceTransparency;
}

/** The capsule radius before the first layout: half the 44pt header button. */
const CAPSULE_RADIUS_GUESS = 22;

export type LiquidGlassStyleType = 'regular' | 'clear';

export function LiquidGlass({
  children,
  radius,
  interactive = true,
  tintColor,
  styleType = 'regular',
  style,
}: {
  children: React.ReactNode;
  /** Tints the glass (a prominent glass button: the primary colour). Always clamped translucent so refraction survives. */
  tintColor?: string;
  /** Fixed corner radius. Omit for a capsule. */
  radius?: number;
  /** The system press response. */
  interactive?: boolean;
  /** Apple Liquid Glass material variant (`'regular'` or `'clear'`). */
  styleType?: LiquidGlassStyleType;
  style?: StyleProp<ViewStyle>;
}) {
  const available = useLiquidGlassAvailable();
  const { colorScheme } = useColorScheme();
  const [capsuleRadius, setCapsuleRadius] = React.useState(CAPSULE_RADIUS_GUESS);
  const onLayout = React.useCallback((e: LayoutChangeEvent) => {
    const next = e.nativeEvent.layout.height / 2;
    setCapsuleRadius((prev) => (prev === next ? prev : next));
  }, []);
  const resolvedTint = React.useMemo(() => translucentGlassTint(tintColor), [tintColor]);

  if (!available || !glassModule) return <>{children}</>;
  const { GlassView } = glassModule;
  return (
    <GlassView
      glassEffectStyle={styleType}
      isInteractive={interactive}
      tintColor={resolvedTint}
      // The app's theme, not the system's: the glass tints with the app.
      colorScheme={colorScheme === 'dark' ? 'dark' : 'light'}
      onLayout={radius == null ? onLayout : undefined}
      style={[{ borderRadius: radius ?? capsuleRadius, borderCurve: 'continuous' }, style]}>
      {children}
    </GlassView>
  );
}

/**
 * Groups neighbouring Liquid Glass controls inside UIKit's `UIGlassContainerEffect`
 * (`GlassContainer`) so adjacent elements blend and sample cleanly. Falls back to
 * a plain `View` when Liquid Glass is unavailable or `GlassContainer` is absent.
 */
export function GlassGroup({
  spacing = 8,
  style,
  children,
}: {
  spacing?: number;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  const available = useLiquidGlassAvailable();
  const GlassContainer = glassModule?.GlassContainer;
  if (!available || !GlassContainer) {
    return <View style={style}>{children}</View>;
  }
  return (
    <GlassContainer spacing={spacing} style={style}>
      {children}
    </GlassContainer>
  );
}

const ROW: ViewStyle = { flexDirection: 'row', alignItems: 'center' };

const FILL_CENTER: StyleProp<ViewStyle> = [StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }];

/**
 * Fixed height, capsule radius, and padding metrics matching `buttonVariants`
 * in `components/ui/button.tsx` so glass capsules skip `onLayout` flashes and
 * non-icon pills render children inside `GlassView` edge-to-edge.
 */
const BUTTON_SIZE_METRICS: Record<
  string,
  { height: number; radius: number; padX: number; padY: number; gap: number }
> = {
  default: { height: 40, radius: 20, padX: 16, padY: 8, gap: 8 },
  sm: { height: 36, radius: 18, padX: 12, padY: 0, gap: 6 },
  lg: { height: 44, radius: 22, padX: 24, padY: 0, gap: 8 },
  xl: { height: 48, radius: 24, padX: 24, padY: 0, gap: 8 },
  icon: { height: 40, radius: 20, padX: 0, padY: 0, gap: 0 },
  'icon-lg': { height: 44, radius: 22, padX: 0, padY: 0, gap: 0 },
  'icon-xl': { height: 56, radius: 28, padX: 0, padY: 0, gap: 0 },
  'icon-md': { height: 36, radius: 18, padX: 0, padY: 0, gap: 0 },
  'icon-sm': { height: 28, radius: 14, padX: 0, padY: 0, gap: 0 },
};

/**
 * Each button draws its own glass, inside its `Pressable`.
 * - An icon button has a fixed box: the glass fills it and holds the icon,
 *   so the icon moves with the glass.
 * - Any other size (`default`, `sm`, `lg`, `xl`) renders its children INSIDE
 *   `LiquidGlass` (offsetting the outer `Pressable`'s padding via negative
 *   margins and applying the same padding inside the glass), so icon + label
 *   bounce and scale synchronously with `UIGlassEffect.isInteractive`.
 */
const glassContent =
  (tintColor?: string, explicitRadius?: number, styleType?: LiquidGlassStyleType): GlassButtonContent =>
  (children, size) => {
    const metrics = BUTTON_SIZE_METRICS[size ?? 'default'] ?? BUTTON_SIZE_METRICS.default;
    const radius = explicitRadius ?? metrics.radius;
    if (size?.startsWith('icon')) {
      return (
        <LiquidGlass tintColor={tintColor} radius={radius} styleType={styleType} style={FILL_CENTER}>
          {children}
        </LiquidGlass>
      );
    }
    return (
      <LiquidGlass
        tintColor={tintColor}
        radius={radius}
        styleType={styleType}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          flexGrow: 1,
          flexShrink: 1,
          gap: metrics.gap,
          height: metrics.height,
          paddingHorizontal: metrics.padX,
          marginHorizontal: -metrics.padX,
          ...(metrics.padY ? { paddingVertical: metrics.padY, marginVertical: -metrics.padY } : null),
        }}>
        {children}
      </LiquidGlass>
    );
  };
const ownGlass = glassContent();
/** The group's shared capsule already draws the glass. */
const sharedGlass: GlassButtonContent = (children) => children;

/** Strips `shadow-sm` from non-ghost `Button` children when mounted on Liquid Glass. */
function stripGlassButtonShadow(children: React.ReactNode): React.ReactNode {
  return React.Children.map(children, (child) => {
    if (!React.isValidElement<{ className?: string; variant?: string }>(child)) return child;
    if (typeof child.type === 'string') return child;
    if (!('variant' in child.props) || child.props.variant === 'ghost') return child;
    const existing = child.props.className ?? '';
    if (existing.includes('shadow-none')) return child;
    return React.cloneElement(child, {
      className: existing ? `${existing} shadow-none` : 'shadow-none',
    });
  });
}

/**
 * Puts every `Button` inside on iOS 26 Liquid Glass. The `Pressable` stays the
 * outer view, so its `hitSlop` keeps working: UIKit only hit-tests a child
 * inside its parent's bounds, so a glass view around the button would cut
 * the touch area to the glass. The glass sits inside the `Pressable` around
 * the content, so a press on the button is a press on the glass. The
 * ghost variant's pressed fill goes: the glass draws the press.
 *
 * `shared`: one glass capsule around the whole group (a button group); the
 * buttons inside draw no glass of their own.
 *
 * Elsewhere (Android, iOS before 26, Reduce Transparency) it renders its
 * children unchanged.
 */
export function GlassButtons({
  children,
  shared = false,
  tintColor,
  radius,
  styleType = 'regular',
}: {
  children: React.ReactNode;
  shared?: boolean;
  /** Tints each button's own glass: a prominent (primary) glass button. Not with `shared`. */
  tintColor?: string;
  /** Fixed corner radius for the glass capsule(s). */
  radius?: number;
  /** Apple Liquid Glass material variant (`'regular'` or `'clear'`). */
  styleType?: LiquidGlassStyleType;
}) {
  const available = useLiquidGlassAvailable();
  const content = React.useMemo(
    () => (tintColor || radius != null || styleType !== 'regular' ? glassContent(tintColor, radius, styleType) : ownGlass),
    [tintColor, radius, styleType],
  );
  // A group stays one row without glass too: in a column slot (a sheet title
  // row's trailing slot) its buttons would stack (the Android workspace
  // switcher's gear and plus).
  if (!available) return shared ? <View style={ROW}>{children}</View> : <>{children}</>;
  const cleanedChildren = shared ? children : stripGlassButtonShadow(children);
  const provided = (
    <GlassButtonContext.Provider value={shared ? sharedGlass : content}>{cleanedChildren}</GlassButtonContext.Provider>
  );
  return shared ? (
    <LiquidGlass radius={radius} styleType={styleType} style={ROW}>
      {provided}
    </LiquidGlass>
  ) : (
    provided
  );
}
