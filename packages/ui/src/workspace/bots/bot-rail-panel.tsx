'use client';

import type { Bot, ProjectSession } from '@kortix/sdk';
import { useBots, useFeatureFlag, useNeedsYou, useProjectSessions } from '@kortix/sdk/react';
import {
  ArchiveIcon,
  ArrowsDownUpIcon,
  CheckCircleIcon,
  ClockIcon,
  DotsThreeIcon,
  FolderOpenIcon,
  FolderSimpleIcon,
  FunnelSimpleIcon,
  PushPinIcon,
  TextAaIcon,
  UserIcon,
  UsersIcon,
} from '@phosphor-icons/react';
import { SessionStatusMark } from '../../session/list/session-status-mark';
import { useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import {
  selectOrderMode,
  selectStatusFilters,
  useSessionFilterStore,
} from '../../internal/stores/session-filter-store';
import { AgentIcon } from '../../icons';
import { CaretRightSolidIcon } from '../../icons/caret-right-solid';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '../../primitives/sidebar';
import { Skeleton } from '../../primitives/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { sessionDisplayLabel, sessionDisplayStatus, type SessionStatusFilter } from '../../session/actions/session-label';
import { useSessionListActions } from '../../session/actions/use-session-list-actions';
import { ProjectSessionList } from '../sidebar/project-session-list';
import { needsYouHref } from './bot-needs-you-section';
import {
  setBotRailAgentShown,
  setBotRailSessionsAgent,
  setBotRailSessionsOwnOnly,
  setBotRailTab,
  useBotRailHiddenAgents,
  useBotRailSessionsAgent,
  useBotRailSessionsOwnOnly,
  useBotRailTab,
  type BotRailTab,
} from './bot-rail-state';
import { BotMarkTile } from '../../internal/components/bot-mark';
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

/** The panel title: Agents and Sessions as two tab triggers, on the title's x. */
export function BotRailTabs() {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tab = useBotRailTab();
  return (
    <Tabs value={tab} onValueChange={(value) => setBotRailTab(value as BotRailTab)} className="min-w-0 flex-1">
      <TabsList type="secondary" size="sm" className="-ml-2">
        <TabsTrigger value="agents" className="w-fit flex-none px-2">
          {t.raw('text279b44d2ab4b')}
        </TabsTrigger>
        <TabsTrigger value="sessions" className="w-fit flex-none px-2">
          {t.raw('text6fa3cbf451b2')}
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

/**
 * Which Agents the panel lists: one checkbox row per Agent, in the title row
 * before +. The funnel reads filled while any Agent is hidden. Drawn on the
 * Agents view only; the Sessions view draws its own view options there.
 */
export function BotRailAgentFilter({ projectId }: { projectId: string }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tab = useBotRailTab();
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const hidden = useBotRailHiddenAgents(projectId);
  const all = (bots.data ?? []).filter((bot) => !bot.archived_at);
  if (tab === 'sessions') return <SessionsViewMenu projectId={projectId} bots={all} />;
  if (all.length < 2) return null;
  const filtered = all.some((bot) => hidden.includes(bot.bot_id));
  const label = t.raw('text638e249f4a15');
  return (
    <DropdownMenu>
      <Hint label={label} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            type="button"
            aria-label={label}
            className={cn(
              'text-muted-foreground hover:text-foreground data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground',
              filtered && 'text-foreground',
            )}
          >
            <FunnelSimpleIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="bottom" align="end" className="max-h-80 min-w-56 overflow-y-auto">
        <DropdownMenuLabel>{t.raw('text279b44d2ab4b')}</DropdownMenuLabel>
        {all.map((bot) => (
          <DropdownMenuCheckboxItem
            key={bot.bot_id}
            checked={!hidden.includes(bot.bot_id)}
            // The menu stays open: a person picks several Agents in one go.
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => setBotRailAgentShown(projectId, bot.bot_id, checked === true)}
          >
            <BotMarkTile bot={bot} tile={18} />
            <span className="truncate">{bot.name}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The status facet's three choices and the store values each one keeps. */
const STATUS_CHOICES = { all: [], running: ['running'], done: ['done'] } as const satisfies Record<string, readonly SessionStatusFilter[]>;
type StatusChoice = keyof typeof STATUS_CHOICES;
const STATUS_VALUES: readonly SessionStatusFilter[] = ['running', 'done', 'stopped', 'failed', 'legacy'];

/** A submenu row: glyph, name, the current value in muted text, then the caret the trigger draws. */
function MenuFacet({ icon, name, value, children, className }: { icon: ReactNode; name: string; value?: string; children: ReactNode; className?: string }) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {icon}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {value ? <span className="text-muted-foreground max-w-28 truncate text-xs">{value}</span> : null}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={cn('min-w-48', className)}>
        <DropdownMenuLabel>{name}</DropdownMenuLabel>
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/**
 * The Sessions view's options, in the title row before +. Sort: last updated
 * or name. Filter: Agents (every Agent's sessions or one Agent's), People
 * (everyone's or only the viewer's own) and Status (all, running, done). The
 * button reads active while a filter is on.
 */
function SessionsViewMenu({ projectId, bots }: { projectId: string; bots: Bot[] }) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.iconRail');
  const tFilter = useTranslations('sidebar.filter');
  const tGoals = useTranslations('goals');
  const tSpaces = useTranslations('spaces.view');
  const tText = useTranslations('hardcodedUi.i18nComplete');
  const openBotId = botIdFromPath(projectId, useUiPathname());
  const agent = useBotRailSessionsAgent(openBotId);
  const ownOnly = useBotRailSessionsOwnOnly();
  const order = useSessionFilterStore(selectOrderMode(projectId));
  const setOrder = useSessionFilterStore((state) => state.setOrderMode);
  const statuses = useSessionFilterStore(selectStatusFilters(projectId));
  const toggleStatus = useSessionFilterStore((state) => state.toggleStatusFilter);
  const byName = order === 'name';
  const picked = agent ? bots.find((bot) => bot.bot_id === agent) : undefined;
  const status: StatusChoice = statuses.length === 0 ? 'all' : statuses.includes('running') ? 'running' : 'done';
  const setStatus = (next: StatusChoice) => {
    const keep: readonly SessionStatusFilter[] = STATUS_CHOICES[next];
    for (const value of STATUS_VALUES) if (statuses.includes(value) !== keep.includes(value)) toggleStatus(projectId, value);
  };
  const statusLabels: Record<StatusChoice, string> = {
    all: tFilter('section.all'),
    running: tFilter('statusValue.running'),
    done: tFilter('statusValue.done'),
  };
  const everyone = tText.raw('textda2e5dc515b1') as string;
  const onlyMe = tText.raw('textbdc0857b99a9') as string;
  const filtered = !!agent || ownOnly || status !== 'all';
  const label = t('sessionViewOptions');
  // A choice keeps the menu open: the list behind it shows the change.
  const stay = (event: Event) => event.preventDefault();
  return (
    <DropdownMenu>
      <Hint label={label} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            type="button"
            aria-label={label}
            className={cn(
              'text-muted-foreground hover:text-foreground data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground',
              filtered && 'text-foreground',
            )}
          >
            <FunnelSimpleIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="bottom" align="start" className="min-w-60">
        <DropdownMenuLabel>{tGoals('properties')}</DropdownMenuLabel>
        <MenuFacet icon={<ArrowsDownUpIcon />} name={tRail('sortHeading')} value={tRail(byName ? 'sortName' : 'sortUpdated')}>
          <DropdownMenuRadioGroup value={byName ? 'name' : 'activity'} onValueChange={(value) => setOrder(projectId, value === 'name' ? 'name' : 'activity')}>
            <DropdownMenuRadioItem value="activity" onSelect={stay}>
              <ClockIcon />
              {tRail('sortUpdated')}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="name" onSelect={stay}>
              <TextAaIcon />
              {tRail('sortName')}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </MenuFacet>
        <MenuFacet icon={<FunnelSimpleIcon />} name={tText.raw('text638e249f4a15') as string}>
          <MenuFacet
            icon={<AgentIcon />}
            name={tText.raw('text279b44d2ab4b') as string}
            value={picked?.name ?? tSpaces('allAgents')}
            className="max-h-80 overflow-y-auto"
          >
            <DropdownMenuRadioGroup value={agent ?? ''} onValueChange={(value) => setBotRailSessionsAgent(value || null, openBotId)}>
              <DropdownMenuRadioItem value="" onSelect={stay}>
                {/* The same 18px slot as an Agent's mark, so the names share one x. */}
                <span className="flex size-4.5 shrink-0 items-center justify-center">
                  <AgentIcon />
                </span>
                {tSpaces('allAgents')}
              </DropdownMenuRadioItem>
              {bots.map((bot) => (
                <DropdownMenuRadioItem key={bot.bot_id} value={bot.bot_id} onSelect={stay}>
                  <BotMarkTile bot={bot} tile={18} />
                  <span className="truncate">{bot.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </MenuFacet>
          <MenuFacet icon={<UserIcon />} name={tText.raw('text7db20897053b') as string} value={ownOnly ? onlyMe : everyone}>
            <DropdownMenuRadioGroup value={ownOnly ? 'me' : 'all'} onValueChange={(value) => setBotRailSessionsOwnOnly(value === 'me')}>
              <DropdownMenuRadioItem value="all" onSelect={stay}>
                <UsersIcon />
                {everyone}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="me" onSelect={stay}>
                <UserIcon />
                {onlyMe}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </MenuFacet>
          <MenuFacet icon={<CheckCircleIcon />} name={tFilter('status')} value={statusLabels[status]}>
            <DropdownMenuRadioGroup value={status} onValueChange={(value) => setStatus(value as StatusChoice)}>
              {(['all', 'running', 'done'] as const).map((choice) => (
                <DropdownMenuRadioItem key={choice} value={choice} onSelect={stay}>
                  {statusLabels[choice]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </MenuFacet>
        </MenuFacet>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The Agents panel beside the rail (`sidebar_rail`). Agents: the Agents the
 * person keeps in the list (`BotRailAgentFilter`), what waits on the viewer,
 * and the latest sessions. Sessions: the full session list with its view options
 * (drawn in `filterSlot`, on the title row). With an Agent open, Needs you
 * and both session lists show that Agent's only.
 */
export function BotRailPanel({ projectId, filterSlot }: { projectId: string; filterSlot?: HTMLElement | null }) {
  const tab = useBotRailTab();
  const pathname = useUiPathname();
  const openBotId = botIdFromPath(projectId, pathname);
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const sessionsAgent = useBotRailSessionsAgent(openBotId);
  const ownOnly = useBotRailSessionsOwnOnly();
  // The flag answered no: nothing to list (a spinner here would never stop).
  if (!flag.isLoading && !flag.enabled) return null;
  if (tab === 'sessions') {
    // Only the sessions the Agents made. The title row draws this view's own menu (`SessionsViewMenu`).
    return <ProjectSessionList projectId={projectId} agent={sessionsAgent ?? undefined} hideSpaces filterSlot={filterSlot} hideViewOptions ownOnly={ownOnly} agentChat />;
  }
  return <AgentsView projectId={projectId} openBotId={openBotId} loading={flag.isLoading} />;
}

function AgentsView({ projectId, openBotId, loading }: { projectId: string; openBotId: string | null; loading: boolean }) {
  const t = useTranslations('botPage');
  const tText = useTranslations('hardcodedUi.i18nComplete');
  // The same cache entry as the rail and the Agents page (`archived: true`).
  const bots = useBots(loading ? null : projectId, { archived: true });
  const [expanded, setExpanded] = useState(false);
  const hidden = useBotRailHiddenAgents(projectId);
  const every = (bots.data ?? []).filter((bot) => !bot.archived_at);
  // The open Agent stays in the list even when the person hid it: its row marks where they are.
  const all = every.filter((bot) => bot.bot_id === openBotId || !hidden.includes(bot.bot_id));
  // On the Agents page (no Agent open) the panel is the whole list and nothing else.
  const shown = expanded || !openBotId ? all : visibleAgents(all, openBotId);

  let body: ReactNode;
  if (loading || bots.isLoading) {
    body = AGENT_SKELETON_ROWS.map(([nameWidth, previewWidth], index) => (
      <li
        key={index}
        aria-busy={index === 0 || undefined}
        aria-hidden={index > 0 || undefined}
        className="flex h-12 items-center gap-3 px-2"
      >
        <Skeleton className="size-7 shrink-0 rounded-lg py-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Skeleton className={cn('h-3.5 rounded-md py-0', nameWidth)} />
          <Skeleton className={cn('h-3 rounded-md py-0', previewWidth)} />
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
  } else if (every.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.empty')}</li>;
  } else {
    body = (
      <>
        {shown.map((bot) => (
          <BotSidebarRow key={bot.bot_id} projectId={projectId} bot={bot} open={bot.bot_id === openBotId} dense />
        ))}
        {openBotId && all.length > AGENTS_SHOWN ? (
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
    // `-mt-2`: an Agent row is taller than a plain row, so the list starts one step higher and its
    // first row sits on the rail's Home line, as every panel's first row does.
    // `-mx-2` with `px-2` inside: the scroller is as wide as the panel, so the rule under the Agents
    // reaches both of its edges while the rows keep the panel's inset.
    <FadedScrollArea fadeColor="from-sidebar" rootClassName="-mx-2 -mt-2 min-h-0 flex-1" className="h-full min-h-0">
      {/* One small gap between the blocks: the rule and each section heading already separate them. */}
      <div className="flex flex-col gap-2 px-2 pb-4">
        <SidebarMenu aria-label={t('title')} className="gap-px">
          {body}
        </SidebarMenu>
{openBotId ? (
          <>
            {/* A rule between the Agents and what follows them, from one edge of the panel to the other. */}
            <div role="separator" className="border-border -mx-2 border-t" />
            <NeedsYouSection projectId={projectId} botId={openBotId} />
            <SessionsSection projectId={projectId} botId={openBotId} />
          </>
        ) : null}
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

/** A section row's status glyph, in the 16px slot every session row uses. */
function RowGlyph({ children }: { children: ReactNode }) {
  return <span className="flex size-4 shrink-0 items-center justify-center">{children}</span>;
}

/** A section's heading and its fold: a click shows or hides the rows under it. The caret shows on hover. */
function SectionHeading({ children, count, open, onToggle }: { children: ReactNode; count?: number; open: boolean; onToggle: () => void }) {
  return (
    <h3 className="text-xs font-normal">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="group/heading text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 transition-colors outline-none focus-visible:ring-2"
      >
        <span className="truncate">{children}</span>
        {count ? <CountBadge count={count} /> : null}
        <CaretRightSolidIcon
          aria-hidden
          className={cn('size-3.5 shrink-0 opacity-0 group-hover/heading:opacity-100 group-focus-visible/heading:opacity-100', open && 'rotate-90')}
        />
      </button>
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
  const feed = useNeedsYou(projectId, botId ? { bot: botId } : undefined);
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState(true);
  const items = (feed.data?.items ?? []).filter((item) => !botId || item.bot_id === botId);
  if (items.length === 0) return null;
  const shown = expanded ? items : items.slice(0, SECTION_ROWS);
  return (
    <section>
      <SectionHeading count={items.length} open={open} onToggle={() => setOpen((value) => !value)}>
        {tText.raw('text74b6abdf5969')}
      </SectionHeading>
      <SidebarMenu className={cn('gap-px', !open && 'hidden')}>
        {shown.map((item) => {
          const href = needsYouHref(projectId, item);
          const body = (
            <>
              <RowGlyph>
                <SessionStatusMark status="needs-you" waitingOn={/^(review|cr):/.test(item.id) ? 'review' : 'answer'} />
              </RowGlyph>
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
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

/** The label of an agent chat's sessions and the metadata key of their topic (the API's `agent-bots/session-label.ts`). */
const AGENT_CHAT_LABELS = ['agent-chat'];
const TOPIC_KEY = 'agent_chat_topic';
/** Sessions read for the folders: enough for the latest topics, one page. */
const TOPIC_SESSIONS = 30;

interface TopicFolder {
  /** The topic, or null for sessions made before topics were recorded: they list without a folder. */
  topic: string | null;
  sessions: ProjectSession[];
}

/** Sessions filed by topic, in the order their newest session comes. Pure. */
function topicFolders(sessions: readonly ProjectSession[]): TopicFolder[] {
  const folders: TopicFolder[] = [];
  const byTopic = new Map<string, TopicFolder>();
  for (const session of sessions) {
    const raw = session.metadata?.[TOPIC_KEY];
    const topic = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    const found = topic ? byTopic.get(topic.toLowerCase()) : undefined;
    if (found) {
      found.sessions.push(session);
      continue;
    }
    const folder: TopicFolder = { topic, sessions: [session] };
    if (topic) byTopic.set(topic.toLowerCase(), folder);
    folders.push(folder);
  }
  return folders;
}

/**
 * The sessions the Agents made for the viewer's chats (the open Agent's, or
 * every Agent's with none open), filed in a folder per topic: the thread they
 * work on. Other sessions are not listed here. "All sessions" switches the
 * panel to its Sessions view.
 */
function SessionsSection({ projectId, botId }: { projectId: string; botId: string | null }) {
  const tText = useTranslations('hardcodedUi.i18nComplete');
  const pathname = useUiPathname();
  const { sessions, isError } = useProjectSessions(projectId, {
    parent: 'root',
    startedBy: 'me',
    agent: botId ?? undefined,
    labels: AGENT_CHAT_LABELS,
    limit: TOPIC_SESSIONS,
  });
  const tList = useTranslations('sidebar');
  const tPin = useTranslations('sidebar.pinArchive');
  const actions = useSessionListActions(projectId);
  const [open, setOpen] = useState(true);
  // The folders a person closed, by topic. A folder starts open.
  const [closed, setClosed] = useState<readonly string[]>([]);
  if (isError || sessions.length === 0) return null;
  const folders = topicFolders(sessions);
  const row = (session: ProjectSession) => {
    const href = uiRoutes().session(projectId, session.session_id);
    const title = sessionDisplayLabel(session);
    const pinned = !!session.pinned_at;
    return (
      <SidebarMenuItem key={session.session_id} className="group/agent-session">
        {/* `group-hover:pr-8`: the title makes room for the row's menu button while it shows. */}
        <SidebarMenuButton
          asChild
          isActive={pathname === href}
          className="text-sidebar-foreground group-focus-within/agent-session:pr-8 group-hover/agent-session:pr-8"
          title={title}
        >
          <HoverPrefetchLink href={href} prefetch>
            <RowGlyph>
              <SessionStatusMark status={sessionDisplayStatus(session, 0)} />
            </RowGlyph>
            <span className="min-w-0 flex-1 truncate">{title}</span>
          </HoverPrefetchLink>
        </SidebarMenuButton>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              aria-label={tList('sessionList.actionsFor', { title })}
              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-focus-within/agent-session:opacity-100 group-hover/agent-session:opacity-100 data-[state=open]:opacity-100"
            >
              <DotsThreeIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start">
            <DropdownMenuItem onSelect={() => void actions.setPinned(session.session_id, !pinned)}>
              <PushPinIcon />
              {tPin(pinned ? 'unpin' : 'pin')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void actions.setArchived(session.session_id, true)}>
              <ArchiveIcon />
              {tPin('archive')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    );
  };
  return (
    <section>
      <SectionHeading open={open} onToggle={() => setOpen((value) => !value)}>{tText.raw('text6fa3cbf451b2')}</SectionHeading>
      <SidebarMenu className={cn('gap-px', !open && 'hidden')}>
        {folders.slice(0, SECTION_ROWS).map((folder) =>
          // A folder needs two sessions: one session alone lists as its own row, under its own name.
          folder.topic && folder.sessions.length > 1 ? (
            <li key={folder.topic} className="flex flex-col gap-px">
              {/* The folder: its topic, then how many sessions it holds. A click folds it. */}
              <button
                type="button"
                aria-expanded={!closed.includes(folder.topic)}
                title={folder.topic}
                onClick={() => {
                  const topic = folder.topic!;
                  setClosed((value) => (value.includes(topic) ? value.filter((item) => item !== topic) : [...value, topic]));
                }}
                className="text-muted-foreground hover:bg-sidebar-row hover:text-foreground focus-visible:ring-ring duration-fast flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-start text-sm transition-colors outline-none focus-visible:ring-2"
              >
                <RowGlyph>{closed.includes(folder.topic) ? <FolderSimpleIcon className="size-4" /> : <FolderOpenIcon className="size-4" />}</RowGlyph>
                <span className="min-w-0 truncate">{folder.topic}</span>
                <span className="shrink-0 text-xs tabular-nums">
                  <span aria-hidden>&bull; </span>
                  {folder.sessions.length}
                </span>
              </button>
              {closed.includes(folder.topic) ? null : <ul className="flex flex-col gap-px ps-6">{folder.sessions.map(row)}</ul>}
            </li>
          ) : (
            row(folder.sessions[0]!)
          ),
        )}
        {folders.length > SECTION_ROWS ? (
          <SidebarMenuItem>
            <SidebarMenuButton className="text-muted-foreground hover:text-foreground text-xs" 
              onClick={() => {
                // The Sessions view, kept to this Agent (every Agent's when none is open).
                setBotRailSessionsAgent(botId, botId);
                setBotRailTab('sessions');
              }}
            >
              {tText.raw('text78648d4d6649')}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
    </section>
  );
}
