'use client';

import type { Bot } from '@kortix/sdk';
import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { ArrowUpRightIcon, CaretDownIcon, CaretRightIcon, MagnifyingGlassIcon, PlusIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import Hint from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiPathname, useUiRouter } from '../../providers/ui-provider';
import { botMarkSlug, BotRowState } from './bot-status';
import { CreateBotDialog } from './create-bot-dialog';

/** Above this many Bots the list gets a search field (the rail panel lists' threshold). */
const SEARCH_THRESHOLD = 10;

/** The Bot a `/bot/<botId>` route opens, or null on any other route. */
export function botIdFromPath(projectId: string, pathname: string | null | undefined): string | null {
  const base = uiRoutes().bots?.(projectId);
  if (!base || !pathname?.startsWith(`${base}/`)) return null;
  const segment = pathname.slice(base.length + 1).split('/')[0];
  return segment ? decodeURIComponent(segment) : null;
}

/** The order of every Bot list: open items first (most first), then the latest activity. */
export function sortBots(bots: readonly Bot[]): Bot[] {
  return [...bots].sort(
    (a, b) => b.open_inbox_count - a.open_inbox_count || b.updated_at.localeCompare(a.updated_at),
  );
}

/**
 * The Bots list, one row per Bot: its mark, its name, and a fixed trailing
 * lane with the open-item count or the live dot. Archived Bots (only a
 * person who can configure them gets them) fold into a closed group at the
 * end. Above 10 Bots a search field sits on top.
 *
 * One list, two hosts: the sidebar panel beside the rail, and the Bots page's
 * own column where the rail is off. It reads the same `useBots` cache entry
 * as the page and the rail.
 */
export function BotSidebarList({ projectId }: { projectId: string }) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const pathname = useUiPathname();
  const openBotId = botIdFromPath(projectId, pathname);
  const [query, setQuery] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);

  const all = bots.data ?? [];
  const needle = query.trim().toLowerCase();
  const matches = (bot: Bot) => !needle || bot.name.toLowerCase().includes(needle);
  const active = sortBots(all.filter((bot) => !bot.archived_at));
  const archived = sortBots(all.filter((bot) => !!bot.archived_at));
  const shownActive = active.filter(matches);
  const shownArchived = archived.filter(matches);
  // A search reaches into the archived group: its matches show without a click.
  const archivedExpanded = archivedOpen || (!!needle && shownArchived.length > 0);

  let body;
  if (!flag.enabled || bots.isLoading) {
    body = (
      <li aria-busy className="flex h-8 items-center px-2">
        <Loading className="size-4" />
      </li>
    );
  } else if (bots.isError) {
    body = (
      <li className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-sm">
        <span className="truncate">{t('sidebar.loadFailed')}</span>
        <button
          type="button"
          onClick={() => void bots.refetch()}
          className="text-foreground focus-visible:ring-ring shrink-0 rounded-sm outline-none hover:underline focus-visible:ring-2"
        >
          {t('tryAgain')}
        </button>
      </li>
    );
  } else if (all.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.empty')}</li>;
  } else if (shownActive.length + shownArchived.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.noMatch')}</li>;
  } else {
    body = (
      <>
        {shownActive.map((bot) => (
          <BotSidebarRow key={bot.bot_id} projectId={projectId} bot={bot} open={bot.bot_id === openBotId} />
        ))}
        {shownArchived.length > 0 ? (
          <li>
            <button
              type="button"
              aria-expanded={archivedExpanded}
              onClick={() => setArchivedOpen((open) => !open)}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast flex w-full items-center gap-1 rounded-md pt-3 pr-1 pb-1 pl-2 text-left text-xs outline-none transition-colors focus-visible:ring-2"
            >
              <span className="truncate">{t('sidebar.archived')}</span>
              {archivedExpanded ? (
                <CaretDownIcon aria-hidden className="size-3 shrink-0" />
              ) : (
                <CaretRightIcon aria-hidden className="cn-rtl-flip size-3 shrink-0" />
              )}
            </button>
          </li>
        ) : null}
        {archivedExpanded
          ? shownArchived.map((bot) => (
              <BotSidebarRow key={bot.bot_id} projectId={projectId} bot={bot} open={bot.bot_id === openBotId} />
            ))
          : null}
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {active.length > SEARCH_THRESHOLD ? (
        <div className="px-2">
          <InputGroupSearch>
            <InputGroupSearchIcon>
              <MagnifyingGlassIcon />
            </InputGroupSearchIcon>
            <InputGroupSearchInput
              size="xs"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('sidebar.search')}
              aria-label={t('sidebar.search')}
            />
          </InputGroupSearch>
        </div>
      ) : null}
      <FadedScrollArea fadeColor="from-sidebar" rootClassName="min-h-0 flex-1" className="h-full min-h-0">
        <SidebarMenu aria-label={t('title')} className="gap-px">
          {body}
        </SidebarMenu>
      </FadedScrollArea>
    </div>
  );
}

/** One Bot: the agent row's geometry (mark, name, a fixed trailing lane so names align). */
function BotSidebarRow({ projectId, bot, open }: { projectId: string; bot: Bot; open: boolean }) {
  const sidebar = useOptionalSidebar();
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  const archived = !!bot.archived_at;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={open}
        className="text-sidebar-foreground gap-2 px-2 [&_[data-slot=agent-mark]>svg]:size-auto!"
      >
        <HoverPrefetchLink
          href={href}
          prefetch
          aria-current={open ? 'page' : undefined}
          onClick={() => {
            if (sidebar?.isMobile) sidebar.setOpenMobile(false);
          }}
        >
          <AgentMark slug={botMarkSlug(bot)} size={14} label={bot.name} />
          <span className={cn('min-w-0 flex-1 truncate', archived && 'text-muted-foreground')}>{bot.name}</span>
          {/* A fixed lane at the row's end, so every name ends on one x whether or not it has a state. */}
          <span className="flex w-6 shrink-0 items-center justify-end">
            <BotRowState bot={bot} />
          </span>
        </HoverPrefetchLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/**
 * The Bots title row's actions in the sidebar panel: the Bots page (↗), then
 * New bot (+), which opens the create dialog here and then the new Bot.
 * Any workspace member may create a Bot (the API's rule).
 */
export function BotRailActions({ projectId }: { projectId: string }) {
  const t = useTranslations('botPage');
  const router = useUiRouter();
  const [creating, setCreating] = useState(false);
  const href = uiRoutes().bots?.(projectId);
  if (!href) return null;
  return (
    // `-mr-1.75` cancels the `icon-base` button's inset: the last glyph ends on the row's edge.
    <div className="-mr-1.75 flex shrink-0 items-center gap-1">
      <Hint label={t('sidebar.allBots')} side="bottom">
        <Button asChild variant="ghost" size="icon-base" className="text-muted-foreground hover:text-foreground">
          <Link href={href} prefetch aria-label={t('sidebar.allBots')}>
            <ArrowUpRightIcon className="cn-rtl-flip size-4" />
          </Link>
        </Button>
      </Hint>
      <Hint label={t('newBot')} side="bottom">
        <Button
          variant="ghost"
          size="icon-base"
          className="text-muted-foreground hover:text-foreground"
          aria-label={t('newBot')}
          onClick={() => setCreating(true)}
        >
          <PlusIcon className="size-4" />
        </Button>
      </Hint>
      <CreateBotDialog
        projectId={projectId}
        open={creating}
        onOpenChange={setCreating}
        onCreated={(bot) => {
          const to = uiRoutes().bots?.(projectId, bot.bot_id);
          if (to) router.push(to);
        }}
      />
    </div>
  );
}
