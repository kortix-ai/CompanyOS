/**
 * ComposerAttachMenu — the composer's `+` pull-down menu (iOS 26 native style).
 *
 * - iOS (`AttachedIosMenu`): the system Liquid Glass menu (`UIButton.menu`
 *   in `modules/kortix-context-menu`), attached above the `+` so it opens
 *   upward and never covers the `+` or the message field.
 * - iOS binaries built before that view (`IosAttachMenu`): the SwiftUI
 *   `Menu`, which grows out of the `+` and covers the composer.
 * The composer holds its full card open while a menu is up
 * (`holdForAttach` in `composer.tsx`), so the input never folds away.
 *   Each action dismisses the keyboard and defers into `requestAnimationFrame`
 *   so `UIMenu` dismissal never races with native pickers or sheets.
 * - Android / fallback (no `ExpoUI`): renders an origin-aware floating dropdown
 *   popover (`@rn-primitives/popover` in `OVERLAY_PORTAL_HOST`) anchored via
 *   `measureInWindow` so it stays pinned above GPU-translated composers even
 *   when the keyboard is open, with LIFO Android Back dismissal and UI-thread
 *   Reanimated entrance (opacity-only under Reduce Motion).
 */
import * as React from 'react';
import * as RN from 'react-native';
import { Keyboard, Platform, Pressable, StyleSheet, View } from 'react-native';
import * as PopoverPrimitive from '@rn-primitives/popover';
import { useColorScheme } from 'nativewind';
import Reanimated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { FullWindowOverlay } from '@/components/kortix/full-window-overlay';
import { LiquidGlass, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import {
  NATIVE_MENU_AVAILABLE,
  NativeMenuButton,
  type NativeMenuItem,
} from '@/components/kortix/native-menu-button';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Separator } from '@/components/ui/separator';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import {
  CameraIcon,
  FileIcon,
  ImageIcon,
  PlusIcon,
  StackIcon,
  type AppIcon,
} from '@/lib/icons';
import type { AttachSourceId } from '@/lib/session/attach-sources';
import { OVERLAY_PORTAL_HOST } from '@/lib/ui/portal-hosts';
import { NativeMenuButtonView, type NativeContextMenuAction } from '@/modules/kortix-context-menu';
import { THEME, toHexColor, withAlpha } from '@/lib/utils/theme';
import { cn } from '@/lib/utils/utils';

/** iOS uses the system menu. `true` forces the RN dropdown everywhere. */
const USE_GLASS_DROPDOWN = false;

const CONTROL_SIZE = 40;
const CONTROL_ICON_SIZE = 21;
const CONTROL_HIT_SLOP = 4;
const POPOVER_RADIUS = 22;
/** The iOS 26 menu corner. */
const GLASS_RADIUS = 28;
const POPOVER_MIN_WIDTH = 216;
const POPOVER_SIDE_OFFSET = 10;
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const LIGHT_POPOVER_SHADOW = `0px 10px 28px ${withAlpha(THEME.light.foreground, 0.14)}`;

function deferAfterMenuDismiss(action: () => void) {
  haptics.tap();
  Keyboard.dismiss();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(action);
  } else {
    action();
  }
}

export interface ComposerAttachMenuProps {
  onPickSource: (source: AttachSourceId) => void;
  onRecentFiles?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  /** Override Liquid Glass styling (defaults to reactive `useLiquidGlassAvailable()`). */
  glassy?: boolean;
  /** Fires when the Android/fallback popover opens or closes so the composer can release `attachHold`. */
  onMenuOpenChange?: (open: boolean) => void;
}

export const ComposerAttachMenu = React.memo(function ComposerAttachMenu({
  onPickSource,
  onRecentFiles,
  disabled = false,
  accessibilityLabel = 'Add photos or files',
  glassy,
  onMenuOpenChange,
}: ComposerAttachMenuProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const liquidGlass = useLiquidGlassAvailable();
  const isGlass = glassy ?? liquidGlass;

  if (NativeMenuButtonView && !USE_GLASS_DROPDOWN) {
    return (
      <AttachedIosMenu
        isDark={isDark}
        isGlass={isGlass}
        disabled={disabled}
        accessibilityLabel={accessibilityLabel}
        onPickSource={onPickSource}
        onRecentFiles={onRecentFiles}
      />
    );
  }

  if (NATIVE_MENU_AVAILABLE && !USE_GLASS_DROPDOWN) {
    return (
      <IosAttachMenu
        isDark={isDark}
        isGlass={isGlass}
        disabled={disabled}
        accessibilityLabel={accessibilityLabel}
        onPickSource={onPickSource}
        onRecentFiles={onRecentFiles}
      />
    );
  }

  return (
    <FallbackAttachMenu
      isDark={isDark}
      isGlass={isGlass}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel}
      onPickSource={onPickSource}
      onRecentFiles={onRecentFiles}
      onMenuOpenChange={onMenuOpenChange}
    />
  );
});

const ATTACH_ACTIONS: NativeContextMenuAction[] = [
  { id: 'camera', title: 'Camera', systemImage: 'camera' },
  { id: 'photos', title: 'Photos', systemImage: 'photo.on.rectangle' },
  { id: 'files', title: 'Files', systemImage: 'doc' },
];
const RECENT_ACTION: NativeContextMenuAction = {
  id: 'recent',
  title: 'Recent files',
  systemImage: 'square.stack',
  section: 1,
};

/**
 * The system menu (`UIButton.menu`, Liquid Glass) attached ABOVE the `+`
 * (`NativeMenuButtonView`): it opens upward and leaves the `+` and the
 * message field visible. React Native draws the `+` face.
 */
function AttachedIosMenu({
  isDark,
  isGlass,
  disabled,
  accessibilityLabel,
  onPickSource,
  onRecentFiles,
}: {
  isDark: boolean;
  isGlass: boolean;
  disabled: boolean;
  accessibilityLabel: string;
  onPickSource: (source: AttachSourceId) => void;
  onRecentFiles?: () => void;
}) {
  const MenuView = NativeMenuButtonView!;
  const colors = THEME[isDark ? 'dark' : 'light'];
  const fill = isGlass
    ? toHexColor(colors.foreground, isDark ? 0.13 : 0.08)
    : toHexColor(colors.secondary);
  const actions = React.useMemo(
    () => (onRecentFiles ? [...ATTACH_ACTIONS, RECENT_ACTION] : ATTACH_ACTIONS),
    [onRecentFiles],
  );
  const handleAction = React.useCallback(
    (event: { nativeEvent: { id: string } }) => {
      const id = event.nativeEvent.id;
      if (id === 'recent') {
        if (onRecentFiles) deferAfterMenuDismiss(onRecentFiles);
        return;
      }
      deferAfterMenuDismiss(() => onPickSource(id as AttachSourceId));
    },
    [onPickSource, onRecentFiles],
  );

  return (
    <MenuView
      actions={actions}
      enabled={!disabled}
      onPressAction={handleAction}
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      style={{ width: CONTROL_SIZE, height: CONTROL_SIZE, opacity: disabled ? 0.5 : 1 }}>
      <View
        pointerEvents="none"
        className="flex-1 items-center justify-center rounded-full"
        style={{ backgroundColor: fill }}>
        <Icon as={PlusIcon} size={CONTROL_ICON_SIZE} className="text-foreground" />
      </View>
    </MenuView>
  );
}

function IosAttachMenu({
  isDark,
  isGlass,
  disabled,
  accessibilityLabel,
  onPickSource,
  onRecentFiles,
}: {
  isDark: boolean;
  isGlass: boolean;
  disabled: boolean;
  accessibilityLabel: string;
  onPickSource: (source: AttachSourceId) => void;
  onRecentFiles?: () => void;
}) {
  const colors = THEME[isDark ? 'dark' : 'light'];
  const circleFillHex = isGlass
    ? toHexColor(colors.foreground, isDark ? 0.13 : 0.08)
    : toHexColor(colors.secondary);

  const sections = React.useMemo<NativeMenuItem[][]>(() => {
    const primary: NativeMenuItem[] = [
      {
        type: 'action',
        title: 'Camera',
        systemImage: 'camera',
        onPress: () => deferAfterMenuDismiss(() => onPickSource('camera')),
      },
      {
        type: 'action',
        title: 'Photos',
        systemImage: 'photo.on.rectangle',
        onPress: () => deferAfterMenuDismiss(() => onPickSource('photos')),
      },
      {
        type: 'action',
        title: 'Files',
        systemImage: 'doc',
        onPress: () => deferAfterMenuDismiss(() => onPickSource('files')),
      },
    ];
    if (!onRecentFiles) return [primary];
    return [
      primary,
      [
        {
          type: 'action',
          title: 'Recent files',
          systemImage: 'square.stack',
          onPress: () => deferAfterMenuDismiss(onRecentFiles),
        },
      ],
    ];
  }, [onPickSource, onRecentFiles]);

  return (
    <NativeMenuButton
      systemImage="plus"
      menuOrder="fixed"
      size={CONTROL_SIZE}
      iconSize={CONTROL_ICON_SIZE}
      circleFillHex={circleFillHex}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel}
      sections={sections}
    />
  );
}

interface FallbackMenuRow {
  key: string;
  label: string;
  icon: AppIcon;
  onPress: () => void;
}

function FallbackAttachMenu({
  isDark,
  isGlass,
  disabled,
  accessibilityLabel,
  onPickSource,
  onRecentFiles,
  onMenuOpenChange,
}: {
  isDark: boolean;
  isGlass: boolean;
  disabled: boolean;
  accessibilityLabel: string;
  onPickSource: (source: AttachSourceId) => void;
  onRecentFiles?: () => void;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const [side, setSide] = React.useState<'top' | 'bottom'>('top');

  return (
    <PopoverPrimitive.Root onOpenChange={onMenuOpenChange}>
      <FallbackAttachPopoverInner
        isDark={isDark}
        isGlass={isGlass}
        disabled={disabled}
        accessibilityLabel={accessibilityLabel}
        side={side}
        onResolveSide={setSide}
        onPickSource={onPickSource}
        onRecentFiles={onRecentFiles}
      />
    </PopoverPrimitive.Root>
  );
}

function FallbackAttachPopoverInner({
  isDark,
  isGlass,
  disabled,
  accessibilityLabel,
  side,
  onResolveSide,
  onPickSource,
  onRecentFiles,
}: {
  isDark: boolean;
  isGlass: boolean;
  disabled: boolean;
  accessibilityLabel: string;
  side: 'top' | 'bottom';
  onResolveSide: (side: 'top' | 'bottom') => void;
  onPickSource: (source: AttachSourceId) => void;
  onRecentFiles?: () => void;
}) {
  const { open, onOpenChange, setTriggerPosition, setContentLayout } = PopoverPrimitive.useRootContext();
  const anchorRef = React.useRef<React.ComponentRef<typeof View>>(null);
  const insets = useSafeAreaInsets();

  const closeMenu = React.useCallback(() => {
    setTriggerPosition(null);
    setContentLayout(null);
    onOpenChange(false);
  }, [onOpenChange, setContentLayout, setTriggerPosition]);

  // Close cleanly if the composer locks while the popover is open.
  React.useEffect(() => {
    if (disabled && open) closeMenu();
  }, [disabled, open, closeMenu]);

  const toggleMenu = React.useCallback(() => {
    if (disabled) return;
    haptics.tap();
    if (open) {
      closeMenu();
      return;
    }
    const node = anchorRef.current;
    // `measureInWindow` returns real screen coordinates even when the composer
    // sits inside a GPU-translated Reanimated container above an open keyboard.
    if (node && typeof node.measureInWindow === 'function') {
      node.measureInWindow((x, y, width, height) => {
        const windowHeight = RN.Dimensions?.get?.('window')?.height ?? 800;
        const spaceAbove = y;
        const spaceBelow = windowHeight - (y + height);
        onResolveSide(spaceAbove >= 220 || spaceAbove >= spaceBelow ? 'top' : 'bottom');
        setTriggerPosition({ width, height, pageX: x, pageY: y });
        onOpenChange(true);
      });
    } else if (node && typeof node.measure === 'function') {
      node.measure((_x, _y, width, height, pageX, pageY) => {
        onResolveSide('top');
        setTriggerPosition({ width, height, pageX, pageY });
        onOpenChange(true);
      });
    } else {
      onResolveSide('top');
      setTriggerPosition({ width: CONTROL_SIZE, height: CONTROL_SIZE, pageX: 16, pageY: 500 });
      onOpenChange(true);
    }
  }, [disabled, open, closeMenu, onResolveSide, setTriggerPosition, onOpenChange]);

  const runItem = React.useCallback(
    (action: () => void) => {
      closeMenu();
      deferAfterMenuDismiss(action);
    },
    [closeMenu],
  );

  const primaryRows = React.useMemo<FallbackMenuRow[]>(
    () => [
      { key: 'camera', label: 'Camera', icon: CameraIcon, onPress: () => runItem(() => onPickSource('camera')) },
      { key: 'photos', label: 'Photos', icon: ImageIcon, onPress: () => runItem(() => onPickSource('photos')) },
      { key: 'files', label: 'Files', icon: FileIcon, onPress: () => runItem(() => onPickSource('files')) },
    ],
    [runItem, onPickSource],
  );

  const colors = THEME[isDark ? 'dark' : 'light'];
  const glassSecondaryStyle = React.useMemo(
    () => (isGlass ? { backgroundColor: withAlpha(colors.foreground, isDark ? 0.13 : 0.08) } : undefined),
    [colors.foreground, isDark, isGlass],
  );

  return (
    <>
      <View ref={anchorRef} collapsable={false}>
        <Button
          variant={isGlass ? 'ghost' : 'secondary'}
          size="icon-md"
          className={cn('rounded-full', isGlass && 'shadow-none')}
          style={glassSecondaryStyle}
          hitSlop={CONTROL_HIT_SLOP}
          onPress={toggleMenu}
          disabled={disabled}
          accessibilityLabel={accessibilityLabel}
          accessibilityState={{ expanded: open, disabled }}>
          <Icon as={PlusIcon} size={CONTROL_ICON_SIZE} />
        </Button>
      </View>

      <PopoverPrimitive.Portal hostName={OVERLAY_PORTAL_HOST}>
        <FullWindowOverlay>
          <PopoverPrimitive.Overlay style={StyleSheet.absoluteFill} closeOnPress>
            <PopoverPrimitive.Content
              side={side}
              align="start"
              sideOffset={POPOVER_SIDE_OFFSET}
              avoidCollisions
              insets={{ top: insets.top + 8, bottom: insets.bottom + 12, left: 16, right: 16 }}>
              <AnimatedPopoverCard
                isDark={isDark}
                isGlass={isGlass}
                side={side}
                onClose={closeMenu}
                primaryRows={primaryRows}
                onRecentFiles={onRecentFiles ? () => runItem(onRecentFiles) : undefined}
              />
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Overlay>
        </FullWindowOverlay>
      </PopoverPrimitive.Portal>
    </>
  );
}

function AnimatedPopoverCard({
  isDark,
  isGlass,
  side,
  onClose,
  primaryRows,
  onRecentFiles,
}: {
  isDark: boolean;
  isGlass: boolean;
  side: 'top' | 'bottom';
  onClose: () => void;
  primaryRows: FallbackMenuRow[];
  onRecentFiles?: () => void;
}) {
  const reduced = useReducedMotion();
  const progress = useSharedValue(0);

  React.useEffect(() => {
    progress.value = withTiming(1, {
      duration: reduced ? 100 : 160,
      easing: EASE_OUT,
    });
  }, [progress, reduced]);

  // LIFO Android Back dismissal so pressing Back closes the menu before anything behind it.
  React.useEffect(() => {
    if (Platform.OS !== 'android') return;
    const subscription = RN.BackHandler?.addEventListener?.('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => subscription?.remove();
  }, [onClose]);

  const animatedStyle = useAnimatedStyle(() => {
    const p = progress.value;
    if (reduced) {
      return { opacity: p };
    }
    const scale = 0.94 + 0.06 * p;
    const translateY = (side === 'top' ? 6 : -6) * (1 - p);
    return {
      opacity: p,
      transform: [{ translateY }, { scale }],
    };
  }, [reduced, side]);

  const rows = (
    <>
      {primaryRows.map((row) => (
        <PopoverMenuRow key={row.key} icon={row.icon} label={row.label} isDark={isDark} onPress={row.onPress} />
      ))}
      {onRecentFiles ? (
        <>
          <Separator className="mx-4 my-1.5 w-auto" />
          <PopoverMenuRow icon={StackIcon} label="Recent files" isDark={isDark} onPress={onRecentFiles} />
        </>
      ) : null}
    </>
  );

  // Liquid Glass: the system material, like the iOS menus. No border, no shadow.
  if (isGlass) {
    return (
      <Reanimated.View
        style={[{ minWidth: POPOVER_MIN_WIDTH, transformOrigin: side === 'top' ? 'left bottom' : 'left top' }, animatedStyle]}>
        <LiquidGlass radius={GLASS_RADIUS} interactive={false}>
          <View className="py-2">{rows}</View>
        </LiquidGlass>
      </Reanimated.View>
    );
  }

  return (
    <Reanimated.View
      className="overflow-hidden border-border bg-popover py-1.5"
      style={[
        {
          minWidth: POPOVER_MIN_WIDTH,
          borderRadius: POPOVER_RADIUS,
          borderCurve: 'continuous',
          borderWidth: StyleSheet.hairlineWidth,
          transformOrigin: side === 'top' ? 'left bottom' : 'left top',
          ...(Platform.OS === 'android'
            ? { elevation: 8 }
            : isDark
              ? undefined
              : { boxShadow: LIGHT_POPOVER_SHADOW }),
        },
        animatedStyle,
      ]}>
      {rows}
    </Reanimated.View>
  );
}

function PopoverMenuRow({
  icon,
  label,
  isDark,
  onPress,
}: {
  icon: AppIcon;
  label: string;
  isDark: boolean;
  onPress: () => void;
}) {
  const colors = THEME[isDark ? 'dark' : 'light'];
  const ripple = React.useMemo(
    () =>
      Platform.OS === 'android'
        ? { color: withAlpha(colors.foreground, 0.1), borderless: false, foreground: true }
        : undefined,
    [colors.foreground],
  );
  return (
    <Pressable
      onPress={onPress}
      android_ripple={ripple}
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      className="flex-row items-center gap-3 px-4 py-2.5 active:bg-accent"
      style={{ minHeight: 44 }}>
      <Icon as={icon} size={20} className="text-popover-foreground" />
      <Text className="text-popover-foreground" style={{ lineHeight: 22 }} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}
