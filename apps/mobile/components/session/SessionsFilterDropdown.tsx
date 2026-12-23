/**
 * SessionsFilterDropdown — grouped filter dropdown anchored to the Sessions
 * page header funnel button. Replaces the old bottom sheet and the top
 * horizontal `All / Mine / Shared / Automated` tab bar with one compact menu:
 *
 *   1. Show (Scope, single-select): All · Mine · Shared · Automated
 *   2. Status (multi-select): Needs you · Running · Done · Stopped · Failed ·
 *      Legacy — proper status icons on both platforms.
 *   3. View / Reset: Archived + Reset (when any filter is active).
 *
 * - iOS (`NATIVE_MENU_AVAILABLE`): real native SwiftUI `Menu` (`NativeMenuButton`)
 *   with native Apple iOS 26 Liquid Glass pull-down morphing, native `Section`
 *   headers/dividers, and `Toggle` items that display both the checkmark and
 *   each option's SF Symbol simultaneously.
 * - Android / fallback: elevated RN popover dropdown anchored below the funnel
 *   button with `<SessionStatusMark>` glyphs and hardware Back dismissal.
 */
import * as React from 'react';
import * as RN from 'react-native';
import { Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import * as PopoverPrimitive from '@rn-primitives/popover';
import Reanimated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';
import { useTranslation } from 'react-i18next';

import { FullWindowOverlay } from '@/components/kortix/full-window-overlay';
import { HEADER_BUTTON_PT, HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import {
  NATIVE_MENU_AVAILABLE,
  NativeMenuButton,
  type NativeMenuItem,
  type SFSymbol,
} from '@/components/kortix/native-menu-button';
import { SessionStatusMark } from '@/components/session/SessionStatusMark';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Separator } from '@/components/ui/separator';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import {
  ArchiveIcon,
  ArrowCounterClockwiseIcon,
  CheckIcon,
  FunnelIcon,
  LightningIcon,
  SquaresFourIcon,
  UserIcon,
  UsersIcon,
  type AppIcon,
} from '@/lib/icons';
import {
  SESSION_STATUS_FILTERS,
  sessionStatusLabel,
  type SessionStatusFilter,
} from '@/lib/session/session-list';
import { SESSION_SCOPES, type SessionScope } from '@/lib/session/session-tree';
import { OVERLAY_PORTAL_HOST } from '@/lib/ui/portal-hosts';
import { THEME, withAlpha } from '@/lib/utils/theme';

const POPOVER_RADIUS = 20;
const POPOVER_MIN_WIDTH = 236;
const POPOVER_SIDE_OFFSET = 8;
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const LIGHT_POPOVER_SHADOW = `0px 10px 30px ${withAlpha(THEME.light.foreground, 0.14)}`;

const SCOPE_ICON: Record<SessionScope, AppIcon> = {
  all: SquaresFourIcon,
  mine: UserIcon,
  shared: UsersIcon,
  automated: LightningIcon,
};

const SCOPE_SF_SYMBOL: Record<SessionScope, SFSymbol> = {
  all: 'square.grid.2x2',
  mine: 'person',
  shared: 'person.2',
  automated: 'bolt',
};

const STATUS_SF_SYMBOL: Record<SessionStatusFilter, SFSymbol> = {
  'needs-you': 'questionmark.circle',
  running: 'rays',
  done: 'checkmark.circle',
  stopped: 'stop.circle',
  failed: 'exclamationmark.circle',
  legacy: 'clock.arrow.circlepath',
};

export interface SessionsFilterDropdownProps {
  scope: SessionScope;
  statuses: ReadonlySet<SessionStatusFilter>;
  archived: boolean;
  /** True when any filter (scope !== 'all', statuses, or archived) is active. */
  active: boolean;
  onSelectScope: (scope: SessionScope) => void;
  onToggleStatus: (status: SessionStatusFilter) => void;
  onToggleArchived: () => void;
  onReset: () => void;
}

export function SessionsFilterDropdown(props: SessionsFilterDropdownProps) {
  if (NATIVE_MENU_AVAILABLE) {
    return <NativeIosFilterMenu {...props} />;
  }
  return (
    <PopoverPrimitive.Root>
      <FallbackFilterDropdownInner {...props} />
    </PopoverPrimitive.Root>
  );
}

/**
 * Native iOS pull-down menu (`SwiftUI.Menu` via `NativeMenuButton`).
 * Mounted directly inside `CollapsibleLargeHeader`'s `GlassButtons` circle so
 * tapping it morphs cleanly into the iOS 26 Liquid Glass system menu.
 */
function NativeIosFilterMenu({
  scope,
  statuses,
  archived,
  active,
  onSelectScope,
  onToggleStatus,
  onToggleArchived,
  onReset,
}: SessionsFilterDropdownProps) {
  const { t } = useTranslation();

  const items = React.useMemo<NativeMenuItem[]>(() => {
    const scopeSection: NativeMenuItem = {
      type: 'section',
      title: 'Show',
      items: SESSION_SCOPES.map(({ value, label }) => ({
        type: 'action',
        title: label,
        systemImage: SCOPE_SF_SYMBOL[value],
        toggle: true,
        checked: scope === value,
        onPress: () => {
          haptics.selection();
          onSelectScope(value);
        },
      })),
    };

    const statusSection: NativeMenuItem = {
      type: 'section',
      title: 'Status',
      items: SESSION_STATUS_FILTERS.map((status) => ({
        type: 'action',
        title: sessionStatusLabel(status),
        systemImage: STATUS_SF_SYMBOL[status],
        toggle: true,
        keepMenuOpen: true,
        checked: statuses.has(status),
        onPress: () => onToggleStatus(status),
      })),
    };

    const viewItems: NativeMenuItem[] = [
      {
        type: 'section',
        items: [
          {
            type: 'action',
            title: t('sessions.archivedView'),
            systemImage: 'archivebox',
            toggle: true,
            checked: archived,
            onPress: onToggleArchived,
          },
          ...(active
            ? [
                {
                  type: 'action' as const,
                  title: 'Reset',
                  systemImage: 'arrow.counterclockwise' as const,
                  destructive: true,
                  onPress: onReset,
                },
              ]
            : []),
        ],
      },
    ];

    return [scopeSection, statusSection, ...viewItems];
  }, [scope, statuses, archived, active, onSelectScope, onToggleStatus, onToggleArchived, onReset, t]);

  return (
    <NativeMenuButton
      systemImage={active ? 'line.3.horizontal.decrease.circle.fill' : 'line.3.horizontal.decrease'}
      accessibilityLabel="Filter sessions"
      menuOrder="fixed"
      size={HEADER_BUTTON_PT}
      iconSize={19}
      items={items}
    />
  );
}

function FallbackFilterDropdownInner({
  scope,
  statuses,
  archived,
  active,
  onSelectScope,
  onToggleStatus,
  onToggleArchived,
  onReset,
}: SessionsFilterDropdownProps) {
  const { open, onOpenChange, setTriggerPosition, setContentLayout } = PopoverPrimitive.useRootContext();
  const anchorRef = React.useRef<React.ComponentRef<typeof View>>(null);
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const { t } = useTranslation();

  const closeMenu = React.useCallback(() => {
    setTriggerPosition(null);
    setContentLayout(null);
    onOpenChange(false);
  }, [onOpenChange, setContentLayout, setTriggerPosition]);

  const toggleMenu = React.useCallback(() => {
    haptics.tap();
    if (open) {
      closeMenu();
      return;
    }
    const node = anchorRef.current;
    if (node && typeof node.measureInWindow === 'function') {
      node.measureInWindow((x, y, width, height) => {
        setTriggerPosition({ width, height, pageX: x, pageY: y });
        onOpenChange(true);
      });
    } else if (node && typeof node.measure === 'function') {
      node.measure((_x, _y, width, height, pageX, pageY) => {
        setTriggerPosition({ width, height, pageX, pageY });
        onOpenChange(true);
      });
    } else {
      const windowWidth = RN.Dimensions?.get?.('window')?.width ?? 390;
      setTriggerPosition({
        width: HEADER_BUTTON_PT,
        height: HEADER_BUTTON_PT,
        pageX: windowWidth - HEADER_BUTTON_PT - 16,
        pageY: insets.top + 8,
      });
      onOpenChange(true);
    }
  }, [open, closeMenu, setTriggerPosition, onOpenChange, insets.top]);

  const windowHeight = RN.Dimensions?.get?.('window')?.height ?? 800;
  const maxMenuHeight = Math.max(260, windowHeight - insets.top - insets.bottom - 120);

  return (
    <>
      <View ref={anchorRef} collapsable={false}>
        <Button
          variant="ghost"
          size={HEADER_BUTTON_SIZE}
          className="rounded-full"
          onPress={toggleMenu}
          accessibilityLabel="Filter sessions"
          accessibilityHint="Opens the session filter menu"
          accessibilityState={{ expanded: open }}>
          <Icon
            as={FunnelIcon}
            size={HEADER_ICON_SIZE}
            className={active ? 'text-primary' : 'text-foreground'}
            weight={active ? 'fill' : undefined}
          />
        </Button>
      </View>

      <PopoverPrimitive.Portal hostName={OVERLAY_PORTAL_HOST}>
        <FullWindowOverlay>
          <PopoverPrimitive.Overlay style={StyleSheet.absoluteFill} closeOnPress>
            <PopoverPrimitive.Content
              side="bottom"
              align="end"
              sideOffset={POPOVER_SIDE_OFFSET}
              avoidCollisions
              insets={{ top: insets.top + 8, bottom: insets.bottom + 12, left: 16, right: 16 }}>
              <AnimatedDropdownCard
                isDark={isDark}
                maxHeight={maxMenuHeight}
                onClose={closeMenu}>
                <DropdownSectionHeader label="Show" />
                {SESSION_SCOPES.map(({ value, label }) => (
                  <DropdownItemRow
                    key={value}
                    leading={<Icon as={SCOPE_ICON[value]} size={16} className="text-foreground" />}
                    label={label}
                    checked={scope === value}
                    isDark={isDark}
                    onPress={() => {
                      haptics.selection();
                      onSelectScope(value);
                    }}
                  />
                ))}

                <Separator className="mx-3.5 my-1.5 w-auto" />

                <DropdownSectionHeader label="Status" />
                {SESSION_STATUS_FILTERS.map((status) => (
                  <DropdownItemRow
                    key={status}
                    leading={
                      <SessionStatusMark
                        status={status}
                        waitingOn={status === 'needs-you' ? 'answer' : undefined}
                      />
                    }
                    label={sessionStatusLabel(status)}
                    checked={statuses.has(status)}
                    isDark={isDark}
                    onPress={() => onToggleStatus(status)}
                  />
                ))}

                <Separator className="mx-3.5 my-1.5 w-auto" />

                <DropdownItemRow
                  leading={<Icon as={ArchiveIcon} size={16} className="text-foreground" />}
                  label={t('sessions.archivedView')}
                  checked={archived}
                  isDark={isDark}
                  onPress={onToggleArchived}
                />

                {active ? (
                  <>
                    <Separator className="mx-3.5 my-1.5 w-auto" />
                    <DropdownItemRow
                      leading={<Icon as={ArrowCounterClockwiseIcon} size={16} className="text-muted-foreground" />}
                      label="Reset"
                      muted
                      isDark={isDark}
                      onPress={() => {
                        onReset();
                        closeMenu();
                      }}
                    />
                  </>
                ) : null}
              </AnimatedDropdownCard>
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Overlay>
        </FullWindowOverlay>
      </PopoverPrimitive.Portal>
    </>
  );
}

function DropdownSectionHeader({ label }: { label: string }) {
  return (
    <View className="px-4 pb-1 pt-1.5">
      <Text
        variant="muted"
        className="font-roobert-medium text-muted-foreground"
        style={{ fontSize: 12, lineHeight: 16 }}
        numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

function AnimatedDropdownCard({
  isDark,
  maxHeight,
  onClose,
  children,
}: {
  isDark: boolean;
  maxHeight: number;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const reduced = useReducedMotion();
  const progress = useSharedValue(0);

  React.useEffect(() => {
    progress.value = withTiming(1, {
      duration: reduced ? 100 : 160,
      easing: EASE_OUT,
    });
  }, [progress, reduced]);

  // LIFO Android Back dismissal so pressing Back closes the dropdown before the screen.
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
    if (reduced) return { opacity: p };
    return {
      opacity: p,
      transform: [{ translateY: -6 * (1 - p) }, { scale: 0.94 + 0.06 * p }],
    };
  }, [reduced]);

  return (
    <Reanimated.View
      className="overflow-hidden border-border bg-popover"
      style={[
        {
          minWidth: POPOVER_MIN_WIDTH,
          borderRadius: POPOVER_RADIUS,
          borderCurve: 'continuous',
          borderWidth: StyleSheet.hairlineWidth,
          transformOrigin: 'right top',
          ...(Platform.OS === 'android'
            ? { elevation: 8 }
            : isDark
              ? undefined
              : { boxShadow: LIGHT_POPOVER_SHADOW }),
        },
        animatedStyle,
      ]}>
      <ScrollView
        showsVerticalScrollIndicator={false}
        bounces={false}
        style={{ maxHeight }}
        contentContainerStyle={{ paddingVertical: 6 }}>
        {children}
      </ScrollView>
    </Reanimated.View>
  );
}

function DropdownItemRow({
  leading,
  label,
  checked = false,
  muted = false,
  isDark,
  onPress,
}: {
  leading: React.ReactNode;
  label: string;
  checked?: boolean;
  muted?: boolean;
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
      accessibilityState={{ selected: checked }}
      accessibilityLabel={label}
      className="flex-row items-center gap-3 px-4 py-2 active:bg-accent"
      style={{ minHeight: 40 }}>
      <View className="h-5 w-5 items-center justify-center">{leading}</View>
      <Text
        className={muted ? 'flex-1 text-muted-foreground' : 'flex-1 text-popover-foreground'}
        style={{ fontSize: 15, lineHeight: 20 }}
        numberOfLines={1}>
        {label}
      </Text>
      {checked ? <Icon as={CheckIcon} size={15} className="text-foreground" /> : null}
    </Pressable>
  );
}
