/**
 * ProjectHeaderActions — the right end of the thread's floating header: the
 * participant stack and the sub-agent chip (`children`), then ONE button
 * group with compose (New session) and `···` (owner, 2026-12-08).
 *
 * The group mirrors the hamburger across the row (`MenuButton`): the same
 * 44pt height (`HEADER_BUTTON_SIZE`), 20pt glyphs. On iOS 26+ it is one
 * shared Liquid Glass capsule (`GlassButtons shared`); elsewhere one
 * `bg-secondary` pill, as `PageHeader`'s nav group. Either way it sits on the
 * page's 16pt padding edge, so there is no `-mr-2.5` pull.
 *
 * Compose (`onNewSession`) starts a new session the way the drawer's New
 * session does (`ProjectScreen` `startNewSession`: project home with the
 * keyboard up). A light haptic on press.
 *
 * `···` (`onOpenMore`): on iOS with the native menu module it is a system
 * pull-down menu (`NativeMenuButton`). Its items are the session menu
 * (`sessionMenuSections`: Pin · Rename · Share · Archive, the thread's work,
 * Restart · Stop, then Delete alone in red), read from ProjectScreen's
 * `SessionActionsProvider` for the open thread's row. Outside that provider,
 * on Android, and on a binary without `ExpoUI`, `onOpenMore` opens
 * `SessionActionsSheet`. Omit `onOpenMore` while the thread's project session
 * has not loaded: the group then holds compose alone (a circle).
 *
 * Share has no header button (Jay, 2026-09-27): it is a row in that menu.
 */
import * as React from 'react';
import { Keyboard, View } from 'react-native';

import { HEADER_BUTTON_SIZE } from '@/components/kortix/header-button';
import { GlassButtons, LIQUID_GLASS_AVAILABLE } from '@/components/kortix/liquid-glass';
import { NATIVE_MENU_AVAILABLE, NativeMenuButton, type NativeMenuItem, type SFSymbol } from '@/components/kortix/native-menu-button';
import { useSessionActionsContext, useSessionMenuSnapshot } from '@/components/session/use-session-actions';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import { DotsThreeIcon, NotePencilIcon } from '@/lib/icons';

/** The glyph inside each button of the group. */
const GROUP_ICON_SIZE = 20;
const HIT_SLOP = { top: 10, bottom: 10 };

interface ProjectHeaderActionsProps {
  /** Omit to hide the `···` button. */
  onOpenMore?: () => void;
  /** Omit to hide the compose button. */
  onNewSession?: () => void;
  /** Controls before the group (the participant stack, `SubAgentHeaderChip`). */
  children?: React.ReactNode;
}

export function ProjectHeaderActions({ onOpenMore, onNewSession, children }: ProjectHeaderActionsProps) {
  const nativeItems = useNativeSessionMenu(!!onOpenMore);

  const compose = onNewSession ? (
    <Button
      variant="ghost"
      size={HEADER_BUTTON_SIZE}
      className="rounded-full"
      onPress={() => {
        haptics.tap();
        Keyboard.dismiss();
        onNewSession();
      }}
      accessibilityLabel="New session"
      hitSlop={HIT_SLOP}>
      <Icon as={NotePencilIcon} size={GROUP_ICON_SIZE} className="text-foreground" />
    </Button>
  ) : null;

  const more = nativeItems ? (
    <NativeMenuButton systemImage="ellipsis" accessibilityLabel="Session actions" items={nativeItems} />
  ) : onOpenMore ? (
    <Button
      variant="ghost"
      size={HEADER_BUTTON_SIZE}
      className="rounded-full"
      onPress={() => {
        Keyboard.dismiss();
        onOpenMore();
      }}
      accessibilityLabel="Session actions"
      hitSlop={{ ...HIT_SLOP, right: 10 }}>
      <Icon as={DotsThreeIcon} size={GROUP_ICON_SIZE} className="text-foreground" />
    </Button>
  ) : null;

  const buttons = compose || more ? (
    <>
      {compose}
      {more}
    </>
  ) : null;

  return (
    <View className="shrink flex-row items-center">
      {children}
      {buttons ? (
        LIQUID_GLASS_AVAILABLE ? (
          <GlassButtons shared>{buttons}</GlassButtons>
        ) : (
          <View className="flex-row items-center rounded-full bg-secondary">{buttons}</View>
        )
      ) : null}
    </View>
  );
}

/** The open thread's session menu as `NativeMenuButton` sections; `null` keeps the sheet. */
function useNativeSessionMenu(enabled: boolean): NativeMenuItem[] | null {
  const ctx = useSessionActionsContext();
  // The header shows the open thread: it follows every change of its state.
  const snapshot = useSessionMenuSnapshot(ctx);
  const session = snapshot?.activeSession ?? null;
  const live = snapshot?.live ?? null;
  const menuFor = ctx?.menuFor;
  const run = ctx?.run;
  return React.useMemo(() => {
    if (!enabled || !NATIVE_MENU_AVAILABLE || !session || !menuFor || !run) return null;
    return menuFor(session, live).map((section) => ({
      type: 'section' as const,
      items: section.map((item) => ({
        type: 'action' as const,
        title: item.title,
        // A file count, or why the row is disabled ("No changes", "Working").
        subtitle: item.subtitle,
        // `sessionMenuSections` names SF Symbols as plain strings.
        systemImage: item.systemImage as SFSymbol,
        destructive: item.destructive,
        disabled: item.disabled,
        onPress: () => {
          Keyboard.dismiss();
          run(session, item.id);
        },
      })),
    }));
  }, [enabled, session, live, menuFor, run]);
}
