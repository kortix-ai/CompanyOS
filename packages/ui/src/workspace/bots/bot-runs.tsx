'use client';

import type { Bot, BotRun } from '@kortix/sdk';
import { useBotInbox, useBotRuns } from '@kortix/sdk/react';
import { CheckCircleIcon, CircleDashedIcon, ClockIcon, XCircleIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { InlineMetaTime } from '../../primitives/inline-meta';
import Loading from '../../primitives/loading';
import { STATUS_TEXT } from '../../primitives/status';
import { UiLink as Link } from '../../providers/ui-provider';

type Group = 'running' | 'needs' | 'done';
const GROUPS: readonly Group[] = ['running', 'needs', 'done'];

/** "4s", "12m", "3h 5m", "2d": the run's length, or how long it has run. Pure. */
export function runDuration(run: Pick<BotRun, 'created_at' | 'finished_at'>, now: number): string {
  const start = Date.parse(run.created_at);
  const end = run.finished_at ? Date.parse(run.finished_at) : now;
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * "Work": the Bot's runs in three groups, newest first in each: Running,
 * Needs you (a run whose session waits on an open inbox item), Done. An
 * empty group is not drawn. Each row opens the run's session.
 */
export function BotRuns({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.work');
  const tPage = useTranslations('botPage');
  const runs = useBotRuns(projectId, bot.bot_id);
  // The same cache entry as the Needs you tab: no second request while both are open.
  const inbox = useBotInbox(projectId, bot.bot_id, { status: 'open' });
  // One clock reading per mount: a running row shows how long it ran when the tab opened.
  const [now] = useState(() => Date.now());

  if (runs.isLoading) {
    return (
      <div aria-busy className="flex justify-center py-6">
        <Loading className="size-5" />
      </div>
    );
  }
  if (runs.isError && !runs.data) {
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('loadFailed')}
        action={
          <Button variant="outline" size="sm" onClick={() => void runs.refetch()}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  const list = [...(runs.data ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at));
  if (list.length === 0) {
    return (
      <EmptyState
        size="sm"
        className="py-16"
        media={<EmptyArt icon={ClockIcon} />}
        title={t('emptyTitle')}
        description={t('emptyDescription', { name: bot.name })}
      />
    );
  }
  const waiting = new Set((inbox.data ?? []).map((item) => item.session_id));
  const groupOf = (run: BotRun): Group => (waiting.has(run.session_id) ? 'needs' : run.status === 'running' ? 'running' : 'done');
  return (
    <div className="space-y-4 px-3 py-3">
      {GROUPS.map((group) => {
        const rows = list.filter((run) => groupOf(run) === group);
        if (rows.length === 0) return null;
        return (
          <section key={group} aria-label={t(`group.${group}`)}>
            <h3 className="text-muted-foreground px-2 pb-1 text-xs">{t(`group.${group}`)}</h3>
            <ul>
              {rows.map((run) => (
                <RunRow key={run.run_id} projectId={projectId} run={run} now={now} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/**
 * One run on one line: its state glyph, its title, what started it and how
 * long it ran. Only a live or failed run carries a hue; a done run is meta ink.
 */
function RunRow({ projectId, run, now }: { projectId: string; run: BotRun; now: number }) {
  const t = useTranslations('botPage.work');
  const failed = run.status === 'failed';
  const running = run.status === 'running';
  const Glyph = running ? CircleDashedIcon : failed ? XCircleIcon : CheckCircleIcon;
  const tone = running ? STATUS_TEXT.success : failed ? STATUS_TEXT.destructive : 'text-muted-foreground';
  return (
    <li>
      <Link
        href={uiRoutes().session(projectId, run.session_id)}
        className="hover:bg-hover focus-visible:ring-ring duration-fast flex h-11 items-center gap-3 rounded-md px-2 transition-colors outline-none focus-visible:ring-2"
      >
        <span className="flex w-5 shrink-0 items-center justify-center">
          <Glyph role="img" aria-label={t(`status.${run.status}`)} className={cn('size-4', tone)} />
        </span>
        <span className={cn('min-w-0 flex-1 truncate text-sm', running || failed ? 'text-foreground' : 'text-muted-foreground')}>
          {run.title || t('untitled')}
        </span>
        <span className="text-muted-foreground shrink-0 text-xs">{t(`trigger.${run.trigger}`)}</span>
        <span className="text-muted-foreground w-12 shrink-0 text-right text-xs tabular-nums">
          <InlineMetaTime date={run.finished_at ?? run.created_at}>{runDuration(run, now)}</InlineMetaTime>
        </span>
      </Link>
    </li>
  );
}
