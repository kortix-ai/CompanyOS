/**
 * NeedsYouPage — what waits on the caller in this project (`kortix_bot`), at
 * `/projects/[id]/needs-you`: the tray at the top right of project home
 * (`NeedsYouButton`). Web's Needs you list (packages/ui bot-needs-you-section)
 * on the Notifications page's layout (`InboxPage`, design.md §15).
 *
 *   header  `SettingsHeader` with the hamburger and "Needs you".
 *   list    One `SettingsGroup` in web's kind order, newest first inside a
 *           kind (`sortNeedsYou`): mark · title · "kind · time". Then
 *           "Resolved today", titled, in muted ink. Pull to refresh.
 *   tap     Where the item is answered (`needsYouTarget`): a session through
 *           the push store's open (the Notifications row's path), a Bot's
 *           chat through `openBotChat`, Review through the tab store. A goal
 *           has no mobile surface: its row is not tappable. The view replaces
 *           this page (useCoveringRoute).
 *   counts  The feed reads again each time this page comes on screen; home's
 *           button reads again when home does (`NeedsYouButton`).
 */

import * as React from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import { useColorScheme } from 'nativewind';
import { useIsFocused } from 'expo-router/react-navigation';
import { useTranslation } from 'react-i18next';
import type { Bot, NeedsYouItem } from '@kortix/sdk';
import { useBots, useNeedsYou } from '@kortix/sdk/react';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { SettingsGroup, SettingsHeader, SettingsPage, SettingsRow } from '@/components/kortix/settings-list';
import { useCoveringRoute, useProjectDrawerOpen, useProjectRoute } from '@/components/session/ProjectRoutes';
import { AgentPixelMark } from '@/components/session/tool/shared/agent-pixel-mark';
import { needsYouTarget } from '@/lib/bots/bot-rows';
import { needsYouKindKey, needsYouMarkSlug, sortNeedsYou } from '@/lib/bots/needs-you-list';
import { haptics } from '@/lib/haptics';
import { shortRelative, spokenRelative } from '@/lib/session/session-list';
import { THEME } from '@/lib/utils/theme';
import { usePushStore } from '@/stores/push-store';
import { useTabStore } from '@/stores/tab-store';

export function NeedsYouPage() {
  const { t } = useTranslation();
  const { projectId, openDrawer, openBotChat } = useProjectRoute();
  const isDrawerOpen = useProjectDrawerOpen();
  // A session opened from a row or the drawer replaces this page with the view.
  useCoveringRoute();
  const feed = useNeedsYou(projectId);
  const bots = useBots(projectId).data;
  const { colorScheme } = useColorScheme();

  // `refetch` is stable; the query object is new on every render.
  const refetch = feed.refetch;
  const isFocused = useIsFocused();
  React.useEffect(() => {
    if (isFocused) void refetch();
  }, [isFocused, refetch]);

  const [refreshing, setRefreshing] = React.useState(false);
  const onRefresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      await refetch();
    } finally {
      setRefreshing(false);
    }
  }, [refetch]);

  /** The row's tap, or undefined when nothing on mobile answers it. */
  const openerFor = (item: NeedsYouItem): (() => void) | undefined => {
    const target = needsYouTarget(item.href);
    if (!target) return undefined;
    if (target.kind === 'session') {
      return () => {
        haptics.tap();
        usePushStore.getState().requestOpen(projectId, target.sessionId);
      };
    }
    if (target.kind === 'review') {
      return () => {
        haptics.tap();
        useTabStore.getState().navigateToPage('page:review');
      };
    }
    const bot = bots?.find((candidate) => candidate.bot_id === target.botId);
    return bot ? () => openBotChat(bot) : undefined;
  };

  const data = feed.data;
  const items = sortNeedsYou(data?.items);
  const resolved = data?.resolved_today ?? [];
  const partial = (data?.failed_sources ?? []).length > 0;
  // The page re-renders on every feed poll (15 s), which keeps the times current.
  const now = Date.now();

  const refreshControl = (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={onRefresh}
      tintColor={colorScheme === 'dark' ? THEME.dark.mutedForeground : THEME.light.mutedForeground}
    />
  );

  const partialLine = partial ? (
    <Text variant="muted" className="px-4 text-center">
      {t('bots.needsYou.partial')}
    </Text>
  ) : null;

  return (
    <View className="flex-1 bg-background">
      <SettingsHeader title={t('bots.needsYou.title')} onOpenMenu={openDrawer} />
      {data && (items.length > 0 || resolved.length > 0) ? (
        <SettingsPage refreshControl={refreshControl}>
          {items.length > 0 ? (
            <SettingsGroup>
              {items.map((item) => (
                <NeedsYouRow key={item.id} item={item} bots={bots} at={item.created_at} now={now} onPress={openerFor(item)} />
              ))}
            </SettingsGroup>
          ) : (
            <Text variant="muted" className="px-4 text-center">
              {t('bots.needsYou.empty')}
            </Text>
          )}
          {partialLine}
          <SettingsGroup title={t('bots.needsYou.resolvedToday')}>
            {resolved.map((item) => (
              <NeedsYouRow
                key={item.id}
                item={item}
                bots={bots}
                at={item.resolved_at ?? item.created_at}
                now={now}
                muted
                onPress={openerFor(item)}
              />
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
          {data ? (
            <>
              <Text variant="muted" className="text-center">
                {t('bots.needsYou.empty')}
              </Text>
              {partialLine}
            </>
          ) : feed.isError ? (
            <>
              <Text variant="muted" className="text-center">
                {t('bots.needsYou.loadFailed')}
              </Text>
              <Button variant="secondary" size="sm" className="rounded-full" onPress={() => void refetch()}>
                <Text>{t('bots.needsYou.tryAgain')}</Text>
              </Button>
            </>
          ) : isDrawerOpen ? null : (
            // One loader at a time: none under the open drawer.
            <KortixLoader />
          )}
        </ScrollView>
      )}
    </View>
  );
}

function NeedsYouRow({
  item,
  bots,
  at,
  now,
  muted = false,
  onPress,
}: {
  item: NeedsYouItem;
  bots: readonly Bot[] | undefined;
  /** The time the row shows: created for an open item, resolved for a resolved one. */
  at: string;
  now: number;
  muted?: boolean;
  onPress: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const kind = t(needsYouKindKey(item.kind));
  const ms = Date.parse(at);
  const time = Number.isFinite(ms) ? shortRelative(ms, now) : '';
  return (
    <SettingsRow
      leading={<AgentPixelMark slug={needsYouMarkSlug(item, bots)} />}
      label={item.title}
      labelClassName={muted ? 'text-muted-foreground' : undefined}
      value={time ? `${kind} · ${time}` : kind}
      right={null}
      onPress={onPress}
      accessibilityLabel={t('bots.needsYou.rowLabel', {
        kind,
        title: item.title,
        time: Number.isFinite(ms) ? spokenRelative(ms, now) : '',
      })}
    />
  );
}
