'use client';

import type { BotRun } from '@kortix/sdk';
import { qk, useBotRuns, useBots, useFeatureFlag } from '@kortix/sdk/react';
import { FlagIcon, FolderSimpleIcon, type Icon } from '@phosphor-icons/react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { CaretRightSolidIcon } from '../../icons/caret-right-solid';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { LONG_AGO, relativeTime } from '../../internal/lib/relative-time';
import { sessionIdFromPath, uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { CountBadge } from '../../primitives/count-badge';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useOptionalSidebar } from '../../primitives/sidebar';
import { useUiPathname } from '../../providers/ui-provider';
import { ShowMoreButton, SIDEBAR_PAGE_SIZE } from '../../session/list/session-list-chrome';
import { useSessionOpenIntent } from '../sidebar/session-open-intent';
import { taskTitle } from './bot-conversation-items';
import { groupAgentSessions } from './bot-nav-model';
import { BotRunStatusLine, useMinuteClock } from './bot-sessions-section';

/** Rows a group shows before its "Show more". */
const GROUP_ROWS = 5;

/** Whether a group is folded, per workspace, Agent and group. Unset: the group's default. */
const foldKey = (projectId: string, agentId: string, group: string) =>
  `kortix:agent-sessions-folded:${projectId}:${agentId}:${group}`;
const foldListeners = new Set<() => void>();
function subscribeFolds(listener: () => void) {
  foldListeners.add(listener);
  return () => foldListeners.delete(listener);
}
function readFold(key: string): boolean | null {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? null : value === '1';
  } catch {
    return null;
  }
}
function writeFold(key: string, folded: boolean) {
  try {
    window.localStorage.setItem(key, folded ? '1' : '0');
  } catch {
    // Storage off (private mode): the fold lasts until the next load.
  }
  foldListeners.forEach((listener) => listener());
}

/** The Agent whose chat was open last, per workspace. */
const lastAgent = new Map<string, string>();

/** That Agent while the open page is one of its sessions (from its cached runs), else null. */
function keptAgent(queryClient: QueryClient, projectId: string, sessionId: string | null): string | null {
  const agentId = lastAgent.get(projectId);
  if (!agentId || !sessionId) return null;
  const runs = queryClient.getQueryData<BotRun[]>(qk.project.botRuns(projectId, agentId));
  return runs?.some((run) => run.session_id === sessionId && run.trigger !== 'chat') ? agentId : null;
}

/**
 * The sessions an Agent started (`kortix_v2_ux`), under the Agents in the
 * sidebar and in the Agents column: a quiet heading with the Agent's name (the
 * workspace's own Sessions list is the last block of the sidebar), then the
 * folders the Agent named, the sessions that run in no folder, and Done (the
 * finished ones in no folder). Each group folds; the fold is kept per
 * workspace, Agent and group. It reads the chat's own runs entry
 * (`useBotRuns`): no request of its own.
 *
 * It shows while the Agent's chat is open (`botId`), and stays while one of
 * its sessions is open, so the row just opened reads as the open one (that
 * entry keeps its poll there). Nothing while the flag is off or the Agent
 * started no session.
 *
 * `as`: `li` in a sidebar menu, `div` elsewhere.
 */
export function AgentSessions({
  projectId,
  botId,
  as = 'li',
}: {
  projectId: string;
  botId: string | null;
  as?: 'li' | 'div';
}) {
  const t = useTranslations('botPage.sessions');
  const headingId = useId();
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const queryClient = useQueryClient();
  const activeSessionId = sessionIdFromPath(useUiPathname(), projectId);

  useEffect(() => {
    if (botId) lastAgent.set(projectId, botId);
  }, [projectId, botId]);

  const agentId = botId ?? keptAgent(queryClient, projectId, activeSessionId);
  const runs = useBotRuns(flag.enabled ? projectId : null, agentId);
  // The sidebar's own Agents entry (archived included): no second request.
  const agentName = useBots(flag.enabled && agentId ? projectId : null, { archived: true }).data?.find((bot) => bot.bot_id === agentId)?.name;
  const groups = useMemo(() => groupAgentSessions(runs.data ?? []), [runs.data]);
  const shown = groups.folders.length + groups.running.length + groups.done.length > 0;
  const now = useMinuteClock(shown);

  if (!flag.enabled || !agentId || !agentName || !shown) return null;

  const rows = { projectId, activeSessionId, now };
  const section = (
    <div role="group" aria-labelledby={headingId} className="flex flex-col">
      <div id={headingId} className="text-muted-foreground flex h-8 items-center px-2 text-xs">
        <span className="truncate">{t('heading', { name: agentName })}</span>
      </div>
      <SidebarMenu>
        {groups.folders.map((folder) => (
          <AgentSessionGroup
            key={folder.key}
            {...rows}
            icon={FolderSimpleIcon}
            label={folder.name}
            runs={folder.runs}
            storageKey={foldKey(projectId, agentId, `folder:${folder.key}`)}
            defaultFolded={false}
          />
        ))}
        <AgentSessionRows {...rows} runs={groups.running} />
        {groups.done.length > 0 ? (
          <AgentSessionGroup
            {...rows}
            icon={FlagIcon}
            label={t('done')}
            runs={groups.done}
            storageKey={foldKey(projectId, agentId, 'done')}
            defaultFolded={groups.folders.length > 0 || groups.running.length > 0}
          />
        ) : null}
      </SidebarMenu>
    </div>
  );
  return as === 'li' ? <li className="mt-3">{section}</li> : section;
}

interface RowsProps {
  projectId: string;
  activeSessionId: string | null;
  now: number;
}

/**
 * A folder or Done: one header row (the glyph, which turns into the caret on
 * hover, the name and the count) that folds the sessions under it.
 */
function AgentSessionGroup({
  icon: Glyph,
  label,
  runs,
  storageKey,
  defaultFolded,
  ...rows
}: RowsProps & { icon: Icon; label: string; runs: BotRun[]; storageKey: string; defaultFolded: boolean }) {
  const folded = useSyncExternalStore(subscribeFolds, () => readFold(storageKey), () => null) ?? defaultFolded;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        type="button"
        aria-expanded={!folded}
        onClick={() => writeFold(storageKey, !folded)}
        className="group/fold text-sidebar-foreground gap-2 px-2"
      >
        <span aria-hidden className="text-muted-foreground flex size-4 shrink-0 items-center justify-center">
          <Glyph className="group-hover/fold:hidden group-focus-visible/fold:hidden" />
          <CaretRightSolidIcon
            className={cn(
              'duration-normal hidden transition-transform ease-out group-hover/fold:block group-focus-visible/fold:block',
              !folded && 'rotate-90',
            )}
          />
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <CountBadge count={runs.length} />
      </SidebarMenuButton>
      {folded ? null : (
        <SidebarMenu>
          <AgentSessionRows {...rows} runs={runs} />
        </SidebarMenu>
      )}
    </SidebarMenuItem>
  );
}

/** The first five rows of a group, then "Show more" (the next page of rows). */
function AgentSessionRows({ runs, ...rows }: RowsProps & { runs: BotRun[] }) {
  const t = useTranslations('botPage.sessions');
  const [limit, setLimit] = useState(GROUP_ROWS);
  return (
    <>
      {runs.slice(0, limit).map((run) => (
        <AgentSessionRow key={run.run_id} {...rows} run={run} />
      ))}
      {runs.length > limit ? (
        // `pl-6` puts the label on the titles' x, past the empty glyph lane.
        <li className="pl-6">
          <ShowMoreButton
            loading={false}
            failed={false}
            label={t('showMore')}
            onClick={() => setLimit((count) => count + SIDEBAR_PAGE_SIZE)}
          />
        </li>
      ) : null}
    </>
  );
}

/**
 * One session on two lines, one step in (an empty glyph lane, so the title
 * sits on the folder name's x): the title over its state. While it runs, the
 * dot and "Working · 3m"; failed, the dot and "Failed"; done, how long ago.
 */
function AgentSessionRow({ projectId, activeSessionId, now, run }: RowsProps & { run: BotRun }) {
  const t = useTranslations('botPage.sessions');
  const locale = useLocale();
  const sidebar = useOptionalSidebar();
  const intent = useSessionOpenIntent(projectId, run.session_id);
  const title = taskTitle(run.title) || t('untitled');
  const finishedAt = run.finished_at ?? run.created_at;
  const active = run.session_id === activeSessionId;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} className="text-sidebar-foreground h-11 gap-2 px-2">
        <HoverPrefetchLink
          {...intent}
          href={uiRoutes().session(projectId, run.session_id)}
          prefetch
          aria-current={active ? 'page' : undefined}
          onClick={() => {
            if (sidebar?.isMobile) sidebar.setOpenMobile(false);
          }}
        >
          <span aria-hidden className="size-4 shrink-0" />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span title={title} className="truncate leading-tight">
              {title}
            </span>
            {run.status === 'done' ? (
              <time dateTime={finishedAt} className="text-muted-foreground truncate text-xs leading-tight font-normal">
                {relativeTime(finishedAt, locale, now, LONG_AGO)}
              </time>
            ) : (
              <BotRunStatusLine run={run} now={now} className="font-normal" />
            )}
          </span>
        </HoverPrefetchLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
