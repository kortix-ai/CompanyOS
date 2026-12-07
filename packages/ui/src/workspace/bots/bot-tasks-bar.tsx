'use client';

import type { BotRun } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { SessionStatusMark } from '../../session/list/session-status-mark';
import { taskLabel, useTaskClock } from './bot-conversation-rows';
import { runDuration } from './bot-runs';
import { BotTaskSteps, shownSteps, stepProgress, workingSubagents } from './bot-task-steps';

/** Tasks the bar lists before it folds the rest into "+N more". */
const SHOWN = 3;

/**
 * The tasks the bar lists: running `child` runs the Bot started itself,
 * newest first. A session a task started (its parent is another task's
 * session) is that task's subagent: it shows on the task's step in progress,
 * not as a task of its own. Pure.
 */
export function barTasks(runs: readonly BotRun[]): BotRun[] {
  const taskSessions = new Set(runs.filter((run) => run.trigger === 'child').map((run) => run.session_id));
  return runs
    .filter((run) => run.trigger === 'child' && run.status === 'running' && !(run.parent_session_id && taskSessions.has(run.parent_session_id)))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/**
 * What the Bot is working on right now, docked above the composer: each task
 * it handed to a background session that still runs, newest first, with its
 * goal, how far its plan is ("2 of 4") and how long it has run, then its plan
 * as a checklist: done steps checked, the step in progress in full ink with
 * the subagents it waits on, steps to do dashed. The chat's task cards scroll
 * away; this stays in view until the last task reports back, and its result
 * lands in the chat. Nothing runs: no bar.
 */
export function BotTasksBar({ runs }: { runs: readonly BotRun[] }) {
  const t = useTranslations('botPage.tasks');
  const running = barTasks(runs);
  const now = useTaskClock(running.length > 0);
  if (running.length === 0) return null;
  const more = running.length - SHOWN;
  return (
    <section aria-label={t('bar', { count: running.length })} className="bg-muted/40 mb-2 rounded-xl border p-1">
      <p className="text-muted-foreground px-2 pt-1 pb-0.5 text-xs">{t('bar', { count: running.length })}</p>
      <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto">
        {running.slice(0, SHOWN).map((run) => {
          const steps = shownSteps(run);
          const progress = stepProgress(steps);
          const subagents = workingSubagents(run, runs);
          return (
            <li key={run.run_id} className="rounded-lg">
              <div title={run.title} className="flex h-8 items-center gap-2 px-2">
                <span className="flex size-4 shrink-0 items-center justify-center">
                  <SessionStatusMark status="running" waitingOn="answer" />
                </span>
                <span className="text-foreground min-w-0 flex-1 truncate text-sm">{taskLabel(run)}</span>
                {steps.length > 0 ? (
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{t('progress', progress)}</span>
                ) : null}
                <span className="text-muted-foreground w-9 shrink-0 text-right text-xs tabular-nums">{runDuration(run, now)}</span>
              </div>
              {steps.length > 0 ? (
                <BotTaskSteps steps={steps} subagents={subagents} className="px-2 pb-1.5" />
              ) : subagents > 0 ? (
                <p className="text-muted-foreground pb-1.5 pl-8 text-xs tabular-nums">{t('subagents', { count: subagents })}</p>
              ) : null}
            </li>
          );
        })}
      </ul>
      {more > 0 ? <p className="text-muted-foreground px-2 pb-1 text-xs">{t('more', { count: more })}</p> : null}
    </section>
  );
}
