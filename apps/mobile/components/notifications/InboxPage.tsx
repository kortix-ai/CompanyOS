/**
 * InboxPage — the caller's notifications across every project (KRTX-1742),
 * at `/projects/[id]/inbox`: the bell at the top right of project home. Layout rules:
 * apps/mobile/design.md → Notifications page.
 *
 *   header  `PageHeader` with the hamburger, "Notifications", and
 *           a "Mark all as read" action while a notification is unread.
 *   list    One `SettingsGroup`, newest first (the newest 50): unread dot ·
 *           title over "kind · project" · time. Pull to refresh.
 *   tap     Marks the row read and opens its session, or its project for an
 *           automation alert, through the push store's open: the path a push
 *           tap takes. A session of this project replaces this page with the
 *           view (useCoveringRoute); another project replaces this one.
 */

import * as React from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import { useColorScheme } from 'nativewind';
import type { InboxNotification } from '@kortix/sdk';
import { useNotificationInbox } from '@kortix/sdk/react';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PageHeader } from '@/components/kortix/page-header';
import { SettingsGroup, SettingsPage, SettingsRow } from '@/components/kortix/settings-list';
import { useToast } from '@/components/kortix/toast-provider';
import { useCoveringRoute, useProjectDrawerOpen, useProjectRoute } from '@/components/session/ProjectRoutes';
import { useAuthContext } from '@/contexts';
import { haptics } from '@/lib/haptics';
import { ListChecksIcon } from '@/lib/icons';
import {
  NOTIFICATION_INBOX_LIMIT,
  inboxOpenTarget,
  inboxRowDetail,
  inboxRowLabel,
  inboxRowTitle,
} from '@/lib/notifications/inbox';
import { shortRelative } from '@/lib/session/session-list';
import { cn } from '@/lib/utils/index';
import { THEME } from '@/lib/utils/theme';
import { usePushStore } from '@/stores/push-store';

const EMPTY_INBOX_ROWS: InboxNotification[] = [];

/** The unread marker, the "needs-you" blue (`SessionStatusMark`). A read row keeps the slot, so titles align. */
function UnreadDot({ unread }: { unread: boolean }) {
  return <View className={cn('size-2 rounded-full', unread && 'bg-kortix-blue')} />;
}

const InboxRow = React.memo(function InboxRow({
  row,
  now,
  onOpen,
}: {
  row: InboxNotification;
  now: number;
  onOpen: (row: InboxNotification) => void;
}) {
  const handlePress = React.useCallback(() => onOpen(row), [onOpen, row]);
  const leading = React.useMemo(() => <UnreadDot unread={!row.read} />, [row.read]);
  return (
    <SettingsRow
      leading={leading}
      label={inboxRowTitle(row)}
      description={inboxRowDetail(row)}
      value={shortRelative(Date.parse(row.created_at), now)}
      right={null}
      onPress={handlePress}
      accessibilityLabel={inboxRowLabel(row, now)}
      accessibilityHint={row.session_id ? 'Opens the session' : 'Opens the workspace'}
    />
  );
});

export function InboxPage() {
  const { openDrawer } = useProjectRoute();
  const isDrawerOpen = useProjectDrawerOpen();
  // A session opened from the drawer or from a row replaces this page with the view.
  useCoveringRoute();
  const { user } = useAuthContext();
  const inbox = useNotificationInbox({ userId: user?.id, limit: NOTIFICATION_INBOX_LIMIT });
  const toast = useToast();
  const { colorScheme } = useColorScheme();

  const [refreshing, setRefreshing] = React.useState(false);
  // `refetch` is stable; the query object is new on every render.
  const refetch = inbox.refetch;
  const onRefresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      await refetch();
    } finally {
      setRefreshing(false);
    }
  }, [refetch]);

  const inboxRef = React.useRef(inbox);
  inboxRef.current = inbox;

  const markAllRead = React.useCallback(() => {
    haptics.tap();
    inboxRef.current.markAllRead().catch(() => toast.error('Unable to mark notifications as read. Try again.'));
  }, [toast]);

  const open = React.useCallback((row: InboxNotification) => {
    haptics.tap();
    // Fire and forget: a failed write leaves the row unread, and opening a session marks it read too.
    if (!row.read) inboxRef.current.markRead([row.id]).catch(() => {});
    const target = inboxOpenTarget(row);
    if (target) usePushStore.getState().requestOpen(target.projectId, target.sessionId);
  }, []);

  const rows = React.useMemo(() => inbox.data?.notifications ?? EMPTY_INBOX_ROWS, [inbox.data?.notifications]);
  // Re-computed when the inbox data updates (each 60 s poll keeps relative times current).
  const now = React.useMemo(() => Date.now(), [inbox.data]);

  const refreshControl = React.useMemo(
    () => (
      <RefreshControl
        refreshing={refreshing}
        onRefresh={onRefresh}
        tintColor={colorScheme === 'dark' ? THEME.dark.mutedForeground : THEME.light.mutedForeground}
      />
    ),
    [refreshing, onRefresh, colorScheme],
  );

  return (
    <View className="flex-1 bg-background">
      <PageHeader
        title="Notifications"
        onOpenDrawer={openDrawer}
        rightActions={
          inbox.unreadCount > 0 ? (
            <Button
              variant="ghost"
              size={HEADER_BUTTON_SIZE}
              className="rounded-full"
              onPress={markAllRead}
              accessibilityLabel="Mark all as read"
              hitSlop={{ top: 10, bottom: 10 }}>
              <Icon as={ListChecksIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
            </Button>
          ) : undefined
        }
      />
      {rows.length > 0 ? (
        <SettingsPage refreshControl={refreshControl}>
          <SettingsGroup>
            {rows.map((row) => (
              <InboxRow key={row.id} row={row} now={now} onOpen={open} />
            ))}
          </SettingsGroup>
        </SettingsPage>
      ) : (
        // Empty or failed, a pull still reloads.
        <ScrollView
          className="flex-1"
          contentContainerClassName="flex-grow items-center justify-center gap-3 px-8"
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}>
          {inbox.isPending ? (
            // One loader at a time: none under the open drawer.
            isDrawerOpen ? null : <KortixLoader />
          ) : inbox.isError ? (
            <>
              <Text variant="muted" className="text-center">
                Unable to load notifications.
              </Text>
              <Button variant="secondary" size="sm" className="rounded-full" onPress={() => void refetch()}>
                <Text>Try again</Text>
              </Button>
            </>
          ) : (
            <Text variant="muted" className="text-center">
              No notifications yet
            </Text>
          )}
        </ScrollView>
      )}
    </View>
  );
}
