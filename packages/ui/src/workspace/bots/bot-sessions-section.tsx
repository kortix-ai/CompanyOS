'use client';

import type { Bot, BotRun } from '@kortix/sdk';
import { useAllBotRuns } from '@kortix/sdk/react';
import { useEffect, useId, useState } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import { StatusDot } from '../../primitives/status';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link } from '../../providers/ui-provider';
import { elapsedMinutes, groupRunsOfBots, runProgress } from './bot-nav-model';
import { BOT_NAV_LIST, BOT_NAV_ROW, BotColumnHeading, BotSectionPending } from './bot-needs-you-section';
import { BotMarkTile } from './bot-status';

/** A group shows this many sessions before "Show all". */
const GROUP_ROWS = 5;

/** The clock a running session's "Working · 3m" reads: ticks every 30 s, and only while `live`. */
export function useMinuteClock(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    // The first tick lands within 30 s; until then a new session reads "0m" (elapsed never goes negative).
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

/**
 * A session's status line: the working dot and "Working · 3m" while it runs,
 * "Done", or the failed dot and "Failed", then "2 of 5" when its task wrote steps.
 */
export function BotRunStatusLine({ run, now, className }: { run: BotRun; now: number; className?: string }) {
  const t = useTranslations('bots.nav');
  const progress = runProgress(run);
  let status: string;
  if (run.status === 'running') {
    const minutes = elapsedMinutes(run.created_at, now);
    const duration =
      minutes < 60 ? t('minutes', { minutes }) : t('hours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
    status = t('workingFor', { duration });
  } else {
    status = run.status === 'done' ? t('done') : t('failed');
  }
  // The hue sits on the dot only: an accent fails contrast as text, so the words stay in meta ink.
  return (
    <span className={cn('text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs leading-tight', className)}>
      {run.status === 'done' ? null : <StatusDot tone={run.status === 'running' ? 'success' : 'destructive'} />}
      <span className="truncate">{status}</span>
      {progress ? (
        <span className="shrink-0 tabular-nums">{t('progress', { done: progress.done, total: progress.total })}</span>
      ) : null}
    </span>
  );
}

/** One session on two lines: its title, then its status line. Opens the session page. */
export function BotRunRow({
  projectId,
  run,
  now,
  onNavigate,
}: {
  projectId: string;
  run: BotRun;
  now: number;
  onNavigate?: () => void;
}) {
  const t = useTranslations('bots.nav');
  const title = run.title?.trim();
  return (
    <li>
      <Link
        href={uiRoutes().session(projectId, run.session_id)}
        prefetch
        onClick={onNavigate}
        className={cn(BOT_NAV_ROW, 'py-1.5')}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cn('truncate leading-tight', title ? 'text-foreground' : 'text-muted-foreground')}>
            {title || t('untitledTask')}
          </span>
          <BotRunStatusLine run={run} now={now} />
        </span>
      </Link>
    </li>
  );
}

/** One Bot's sessions under its mark, name and count; past five rows the rest fold behind "Show all". */
function BotRunGroupBlock({
  projectId,
  bot,
  runs,
  now,
  onNavigate,
}: {
  projectId: string;
  bot: Bot;
  runs: BotRun[];
  now: number;
  onNavigate: () => void;
}) {
  const t = useTranslations('bots.nav');
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? runs : runs.slice(0, GROUP_ROWS);
  return (
    <div className="flex flex-col">
      <p className="text-muted-foreground flex h-7 min-w-0 items-center gap-1.5 px-2 text-xs">
        <BotMarkTile bot={bot} tile={18} />
        <span className="truncate">{bot.name}</span>
        <CountBadge count={runs.length} />
      </p>
      <ul className={BOT_NAV_LIST}>
        {shown.map((run) => (
          <BotRunRow key={run.run_id} projectId={projectId} run={run} now={now} onNavigate={onNavigate} />
        ))}
      </ul>
      {runs.length > GROUP_ROWS ? (
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          className="text-muted-foreground hover:text-foreground w-fit"
        >
          {expanded ? t('showLess') : t('showAll', { count: runs.length })}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The Bots column's "Sessions": the working sessions of the caller's Bot
 * chats, grouped by Bot (the Bot that moved last on top). Each row opens the
 * normal session page. While the read loads, or after a failed first read,
 * the heading stays over the spinner or a retry. Hidden while there is none.
 */
export function BotSessionsSection({ projectId, bots }: { projectId: string; bots: readonly Bot[] }) {
  const t = useTranslations('bots.nav');
  const headingId = useId();
  const sidebar = useOptionalSidebar();
  const runs = useAllBotRuns(projectId);
  const list = runs.data ?? [];
  const now = useMinuteClock(list.some((run) => run.status === 'running'));
  if (!runs.data && (runs.isLoading || runs.isError)) {
    return (
      <section aria-labelledby={headingId} className="flex flex-col">
        <BotColumnHeading id={headingId} label={t('sessions')} />
        <BotSectionPending failed={runs.isError} onRetry={() => void runs.refetch()} />
      </section>
    );
  }
  // Only the Bots the list holds: a disabled agent's sessions never show under a raw slug.
  const groups = groupRunsOfBots(list, bots);
  if (groups.length === 0) return null;
  const botsById = new Map(bots.map((bot) => [bot.bot_id, bot]));
  const close = () => {
    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
  };
  return (
    <section aria-labelledby={headingId} className="flex flex-col">
      <BotColumnHeading id={headingId} label={t('sessions')} />
      <div className="flex flex-col gap-1">
        {groups.map((group) => {
          const bot = botsById.get(group.botId);
          return bot ? (
            <BotRunGroupBlock
              key={group.botId}
              projectId={projectId}
              bot={bot}
              runs={group.runs}
              now={now}
              onNavigate={close}
            />
          ) : null;
        })}
      </div>
    </section>
  );
}
