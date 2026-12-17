'use client';

import type { AgentEditorRow } from '../../customize/agents/agent-tabs';
import type { Bot } from '@kortix/sdk';
import { useBots, useFeatureFlag, useNeedsYou, useProjectSessions } from '@kortix/sdk/react';
import {
  HardDriveIcon,
  KeyIcon,
  PlugsConnectedIcon,
  PuzzlePieceIcon,
  SparkleIcon,
  TimerIcon,
  WrenchIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { relativeTime } from '../../internal/lib/relative-time';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from '../../primitives/sidebar';
import { Skeleton } from '../../primitives/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { sessionDisplayLabel } from '../../session/actions/session-label';
import { ProjectSessionList } from '../sidebar/project-session-list';
import { needsYouHref } from './bot-needs-you-section';
import { setBotRailTab, openBotSettings, useBotRailTab, type BotRailTab } from './bot-rail-state';
import { BotSidebarRow, botIdFromPath } from './bot-sidebar-list';

/** Agents the list shows before "Show more". The open Agent is always among them. */
const AGENTS_SHOWN = 5;
/** Rows a section (Needs you, Sessions) shows in the Agents view. */
const SECTION_ROWS = 5;

const AGENT_SKELETON_ROWS = [
  ['w-24', 'w-36'],
  ['w-20', 'w-32'],
  ['w-28', 'w-28'],
] as const;

/**
 * The open Agent's settings, as rows under its name: each opens the Agent's
 * settings dialog on that row. The icons are the dialog's own.
 */
const SETTINGS_ROWS: readonly { row: AgentEditorRow; label: string; icon: Icon }[] = [
  { row: 'connections', label: 'textc3d2e79ebdd0', icon: PlugsConnectedIcon },
  { row: 'files', label: 'textabc7e9892806', icon: HardDriveIcon },
  { row: 'secrets', label: 'textd8707d411d99', icon: KeyIcon },
  { row: 'triggers', label: 'texte62f2148a64d', icon: TimerIcon },
  { row: 'skills', label: 'text66d0f523a379', icon: SparkleIcon },
  { row: 'extensions', label: 'textfe3436af86b4', icon: PuzzlePieceIcon },
  { row: 'tools', label: 'textea93d6a262ec', icon: WrenchIcon },
];

/** The panel title: Agents and Sessions as two tab triggers, on the title's x. */
export function BotRailTabs() {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tab = useBotRailTab();
  return (
    <Tabs value={tab} onValueChange={(value) => setBotRailTab(value as BotRailTab)} className="min-w-0 flex-1">
      <TabsList type="secondary" size="sm" className="-ml-2.5">
        <TabsTrigger value="agents" className="w-fit flex-none px-2.5">
          {t.raw('text279b44d2ab4b')}
        </TabsTrigger>
        <TabsTrigger value="sessions" className="w-fit flex-none px-2.5">
          {t.raw('text6fa3cbf451b2')}
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

/**
 * The Agents panel beside the rail (`sidebar_rail`). Agents: the Agents, the
 * open Agent's settings rows under its name, what waits on the viewer, and
 * the latest sessions. Sessions: the full session list with its view options
 * (drawn in `filterSlot`, on the title row). With an Agent open, Needs you
 * and both session lists show that Agent's only.
 */
export function BotRailPanel({ projectId, filterSlot }: { projectId: string; filterSlot?: HTMLElement | null }) {
  const tab = useBotRailTab();
  const pathname = useUiPathname();
  const openBotId = botIdFromPath(projectId, pathname);
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  // The flag answered no: nothing to list (a spinner here would never stop).
  if (!flag.isLoading && !flag.enabled) return null;
  if (tab === 'sessions') {
    return <ProjectSessionList projectId={projectId} agent={openBotId ?? undefined} hideSpaces filterSlot={filterSlot} />;
  }
  return <AgentsView projectId={projectId} openBotId={openBotId} loading={flag.isLoading} />;
}

function AgentsView({ projectId, openBotId, loading }: { projectId: string; openBotId: string | null; loading: boolean }) {
  const t = useTranslations('botPage');
  const tText = useTranslations('hardcodedUi.i18nComplete');
  // The same cache entry as the rail and the Agents page (`archived: true`).
  const bots = useBots(loading ? null : projectId, { archived: true });
  const [expanded, setExpanded] = useState(false);
  const all = (bots.data ?? []).filter((bot) => !bot.archived_at);
  const shown = expanded ? all : visibleAgents(all, openBotId);

  let body: ReactNode;
  if (loading || bots.isLoading) {
    body = AGENT_SKELETON_ROWS.map(([nameWidth, previewWidth], index) => (
      <li
        key={index}
        aria-busy={index === 0 || undefined}
        aria-hidden={index > 0 || undefined}
        className="flex h-10 items-center gap-2.5 px-2"
      >
        <Skeleton className="size-6 shrink-0 rounded-md py-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Skeleton className={cn('h-3 rounded-md py-0', nameWidth)} />
          <Skeleton className={cn('h-2.5 rounded-md py-0', previewWidth)} />
        </div>
      </li>
    ));
  } else if (bots.isError) {
    body = (
      <li className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-sm">
        <span className="truncate">{t('sidebar.loadFailed')}</span>
        <Button variant="ghost" className="shrink-0" onClick={() => void bots.refetch()}>
          {t('tryAgain')}
        </Button>
      </li>
    );
  } else if (all.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.empty')}</li>;
  } else {
    body = (
      <>
        {shown.map((bot) => (
          <AgentRow key={bot.bot_id} projectId={projectId} bot={bot} open={bot.bot_id === openBotId} />
        ))}
        {all.length > AGENTS_SHOWN ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              className="text-muted-foreground hover:text-foreground"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {/* The marks' 24px lane, so the words start on the names' x. */}
              <span className="w-6 shrink-0 text-center text-xs tabular-nums">{expanded ? '' : `+${all.length - shown.length}`}</span>
              <span className="truncate text-xs">{tText.raw(expanded ? 'text94ea9b1d33a0' : 'textf5c9bd131486')}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </>
    );
  }

  return (
    <FadedScrollArea fadeColor="from-sidebar" rootClassName="min-h-0 flex-1" className="h-full min-h-0">
      <div className="flex flex-col gap-5 pb-4">
        <SidebarMenu aria-label={t('title')} className="gap-px">
          {body}
        </SidebarMenu>
        <NeedsYouSection projectId={projectId} botId={openBotId} />
        <SessionsSection projectId={projectId} botId={openBotId} />
      </div>
    </FadedScrollArea>
  );
}

/** The first `AGENTS_SHOWN` Agents in the API's order; the open one takes the last place when it sits below them. */
function visibleAgents(all: Bot[], openBotId: string | null): Bot[] {
  const head = all.slice(0, AGENTS_SHOWN);
  if (!openBotId || head.some((bot) => bot.bot_id === openBotId)) return head;
  const open = all.find((bot) => bot.bot_id === openBotId);
  return open ? [...head.slice(0, AGENTS_SHOWN - 1), open] : head;
}

/** One Agent, and under the open one its settings rows (a person who may configure it; My Kortix has none). */
function AgentRow({ projectId, bot, open }: { projectId: string; bot: Bot; open: boolean }) {
  const tText = useTranslations('hardcodedUi.i18nComplete');
  const settings = open && bot.access.configure && !bot.builtin;
  return (
    <>
      <BotSidebarRow projectId={projectId} bot={bot} open={open} dense />
      {settings ? (
        <li>
          {/* `mx-5`: the rule sits under the mark's centre (8px row inset + 12px). */}
          <SidebarMenuSub className="mx-5 my-1 gap-px px-2 py-0">
            {SETTINGS_ROWS.map(({ row, label, icon: Glyph }) => (
              <SidebarMenuSubItem key={row}>
                <SidebarMenuSubButton asChild>
                  <button type="button" className="w-full" onClick={() => openBotSettings(bot.bot_id, row)}>
                    <Glyph />
                    <span className="truncate">{tText.raw(label)}</span>
                  </button>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ))}
          </SidebarMenuSub>
        </li>
      ) : null}
    </>
  );
}

function SectionHeading({ children, count }: { children: ReactNode; count?: number }) {
  return (
    <h3 className="text-foreground flex h-7 items-center gap-1.5 px-2 text-xs font-medium">
      <span className="truncate">{children}</span>
      {count ? <CountBadge count={count} /> : null}
    </h3>
  );
}

/**
 * What waits on the viewer: the open Agent's items, or every Agent's with
 * none open. Drawn only while something waits; a row opens the place that
 * answers it.
 */
function NeedsYouSection({ projectId, botId }: { projectId: string; botId: string | null }) {
  const tText = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const feed = useNeedsYou(projectId, botId ? { bot: botId } : undefined);
  const [expanded, setExpanded] = useState(false);
  const items = (feed.data?.items ?? []).filter((item) => !botId || item.bot_id === botId);
  if (items.length === 0) return null;
  const shown = expanded ? items : items.slice(0, SECTION_ROWS);
  return (
    <section>
      <SectionHeading count={items.length}>{tText.raw('text74b6abdf5969')}</SectionHeading>
      <SidebarMenu className="gap-px">
        {shown.map((item) => {
          const href = needsYouHref(projectId, item);
          const body = (
            <>
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{relativeTime(item.created_at, locale)}</span>
            </>
          );
          return (
            <SidebarMenuItem key={item.id}>
              {href ? (
                <SidebarMenuButton asChild className="text-sidebar-foreground" title={item.title}>
                  <Link href={href}>{body}</Link>
                </SidebarMenuButton>
              ) : (
                <div className="text-sidebar-foreground flex h-8 items-center gap-2 px-2 text-sm">{body}</div>
              )}
            </SidebarMenuItem>
          );
        })}
        {items.length > SECTION_ROWS ? (
          <SidebarMenuItem>
            <SidebarMenuButton className="text-muted-foreground hover:text-foreground text-xs" onClick={() => setExpanded((value) => !value)}>
              {tText.raw(expanded ? 'text94ea9b1d33a0' : 'textf5c9bd131486')}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
    </section>
  );
}

/**
 * The latest sessions the viewer started: the open Agent's, or every Agent's
 * with none open. "All sessions" switches the panel to its Sessions view,
 * where the list has its view options.
 */
function SessionsSection({ projectId, botId }: { projectId: string; botId: string | null }) {
  const tText = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const pathname = useUiPathname();
  const { sessions, isError } = useProjectSessions(projectId, {
    parent: 'root',
    startedBy: 'me',
    agent: botId ?? undefined,
    limit: SECTION_ROWS + 1,
  });
  if (isError || sessions.length === 0) return null;
  return (
    <section>
      <SectionHeading>{tText.raw('text6fa3cbf451b2')}</SectionHeading>
      <SidebarMenu className="gap-px">
        {sessions.slice(0, SECTION_ROWS).map((session) => {
          const href = uiRoutes().session(projectId, session.session_id);
          const title = sessionDisplayLabel(session);
          return (
            <SidebarMenuItem key={session.session_id}>
              <SidebarMenuButton asChild isActive={pathname === href} className="text-sidebar-foreground" title={title}>
                <HoverPrefetchLink href={href} prefetch>
                  <span className="min-w-0 flex-1 truncate">{title}</span>
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                    {relativeTime(session.updated_at ?? session.created_at, locale)}
                  </span>
                </HoverPrefetchLink>
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })}
        {sessions.length > SECTION_ROWS ? (
          <SidebarMenuItem>
            <SidebarMenuButton className="text-muted-foreground hover:text-foreground text-xs" onClick={() => setBotRailTab('sessions')}>
              {tText.raw('text78648d4d6649')}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
    </section>
  );
}
