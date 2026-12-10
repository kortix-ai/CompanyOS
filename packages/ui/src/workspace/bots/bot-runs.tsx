'use client';

import type { Bot, BotRun } from '@kortix/sdk';
import { useBotRuns, useNeedsYou } from '@kortix/sdk/react';
import { ClockIcon } from '@phosphor-icons/react';
import { formatDistanceToNowStrict } from 'date-fns';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { InlineMetaTime } from '../../primitives/inline-meta';
import Loading from '../../primitives/loading';
import { UiLink as Link } from '../../providers/ui-provider';
import { shortRelative } from '../../session/actions/project-session-list-helpers';
import type { SessionDisplayStatus } from '../../session/actions/session-label';
import { SessionStatusMark } from '../../session/list/session-status-mark';
import { useSessionOpenIntent } from '../sidebar/session-open-intent';
import { useTaskClock } from './bot-conversation-rows';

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
 * The runs the Work tab lists: the Bot's working sessions. The chat's own
 * run (`trigger: 'chat'`) is the DM itself, which stays out of every session
 * list, so it is left out here too. Pure.
 */
export function workRuns(runs: readonly BotRun[]): BotRun[] {
  return runs.filter((run) => run.trigger !== 'chat').sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/**
 * "Tasks": the Bot's working sessions in three groups, newest first in each:
 * Running, Needs you (a session with an open item in the workspace's Needs
 * you feed), Done. An empty group is not drawn. Each row opens the session:
 * the Work tab is the one place a Bot page links to its sessions; the chat
 * never does.
 */
export function BotRuns({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.work');
  const tPage = useTranslations('botPage');
  const runs = useBotRuns(projectId, bot.bot_id);
  // The same cache entry as the Needs you tab: no second request while both are open.
  const needs = useNeedsYou(projectId, { bot: bot.bot_id });
  // The clock ticks while a run is running, so its time moves on screen.
  const now = useTaskClock((runs.data ?? []).some((run) => run.status === 'running'));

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
  const list = workRuns(runs.data ?? []);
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
  const waiting = new Set((needs.data?.items ?? []).flatMap((item) => (item.session_id ? [item.session_id] : [])));
  const groupOf = (run: BotRun): Group => (waiting.has(run.session_id) ? 'needs' : run.status === 'running' ? 'running' : 'done');
  return (
    // `px-2.5` plus the row's `px-2.5` puts every glyph and header on the tab row's first label.
    <div className="space-y-3 px-2.5 py-2">
      {GROUPS.map((group) => {
        const rows = list.filter((run) => groupOf(run) === group);
        if (rows.length === 0) return null;
        // A live group shows the longest-running first; the others the latest first.
        if (group === 'running') rows.reverse();
        return (
          <section key={group} aria-label={t(`group.${group}`)}>
            <h3 className="text-muted-foreground flex h-7 items-center px-2.5 text-xs">{t(`group.${group}`)}</h3>
            <ul>
              {rows.map((run) => (
                <RunRow key={run.run_id} projectId={projectId} run={run} needsYou={group === 'needs'} now={now} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/** The session list's status for a run: a run that waits on the viewer is `needs-you`. */
function runMarkStatus(run: BotRun, needsYou: boolean): SessionDisplayStatus {
  return needsYou ? 'needs-you' : run.status;
}

/**
 * One run on one `h-8` line, as a sidebar session row: the session status
 * glyph, the title, what started it when that is a schedule or a channel, and a time.
 * A running row shows how long it has run; any other row how long ago it
 * ended, with the exact time on hover. Name ink only where the viewer acts
 * (Needs you, Failed); a running or done row reads in meta ink.
 */
function RunRow({ projectId, run, needsYou, now }: { projectId: string; run: BotRun; needsYou: boolean; now: number }) {
  const t = useTranslations('botPage.work');
  const running = run.status === 'running';
  const attention = needsYou || run.status === 'failed';
  const at = run.finished_at ?? run.created_at;
  const label = needsYou ? t('group.needs') : t(`status.${run.status}`);
  // Hover or focus starts the run session's open read, as a sidebar session row does.
  const intent = useSessionOpenIntent(projectId, run.session_id);
  return (
    <li className="hover:bg-hover duration-fast relative flex h-8 items-center gap-2 rounded-md px-2.5 transition-colors">
      <span role="img" aria-label={label} className="flex size-4 shrink-0 items-center justify-center">
        <SessionStatusMark status={runMarkStatus(run, needsYou)} waitingOn="answer" />
      </span>
      <Link
        {...intent}
        href={uiRoutes().session(projectId, run.session_id)}
        className="focus-visible:after:ring-ring flex min-w-0 flex-1 items-baseline gap-1.5 outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2"
      >
        <span className={cn('min-w-0 truncate text-sm', attention ? 'text-foreground' : 'text-muted-foreground')}>
          {run.title || t('untitled')}
        </span>
        {/* Every row is a task the chat started: only a schedule or a channel is worth a word. */}
        {run.trigger === 'chat' || run.trigger === 'child' ? null : (
          <span className="text-muted-foreground shrink-0 text-xs">{t(`trigger.${run.trigger}`)}</span>
        )}
      </Link>
      <span className="text-muted-foreground relative z-10 w-10 shrink-0 text-right text-xs tabular-nums">
        <InlineMetaTime date={at}>
          {running ? runDuration(run, now) : shortRelative(formatDistanceToNowStrict(new Date(at), { addSuffix: false }))}
        </InlineMetaTime>
      </span>
    </li>
  );
}
