'use client';

import type { BotRunStep } from '@kortix/sdk';
import { CaretRightIcon, ClockIcon } from '@phosphor-icons/react';
import { useEffect, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { BotTaskSteps, shownSteps } from './bot-task-steps';
import type { FinishedWork } from './bot-conversation-items';
import { elapsedWords, LONG_STEP_MS, planPlace, TIMER_AFTER_MS } from './work-progress';

/** Milliseconds since `since`, once a second; null without a start. */
function useElapsed(since: string | null | undefined): number | null {
  const start = since ? Date.parse(since) : Number.NaN;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (Number.isNaN(start)) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [start]);
  return Number.isNaN(start) ? null : Math.max(0, now - start);
}

/** When `value` last changed, as the reader saw it (ms). */
function useChangedAt(value: string): number {
  const [state, setState] = useState(() => ({ value, at: Date.now() }));
  if (state.value !== value) setState({ value, at: Date.now() });
  return state.at;
}

/**
 * How long the work runs, after its words: " · 24s" once it is worth saying
 * (`TIMER_AFTER_MS`). `step`: the words of the step the line names; the same
 * ones for a minute read "still on this step · 1m 20s". Its own component, so
 * the clock draws these few letters again and not the row.
 */
export function WorkClock({ since, step }: { since: string | undefined; step?: string }) {
  const t = useTranslations('botPage.chat.progress');
  const elapsed = useElapsed(since);
  const changedAt = useChangedAt(step ?? '');
  if (elapsed === null || elapsed < TIMER_AFTER_MS) return null;
  const onStep = step === undefined ? 0 : Math.min(elapsed, Date.now() - changedAt);
  return (
    <span data-testid="work-clock" aria-hidden className="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums">
      {onStep >= LONG_STEP_MS ? `· ${t('stillOnStep')} · ${elapsedWords(onStep)}` : `· ${elapsedWords(elapsed)}`}
    </span>
  );
}

/** "· 2 of 5" after the title of work with a plan. Nothing without one. */
export function WorkPlace({ steps }: { steps: readonly BotRunStep[] | undefined }) {
  const t = useTranslations('botPage.chat.progress');
  const place = planPlace(steps);
  return place ? <span className="shrink-0 whitespace-nowrap tabular-nums">{`· ${t('place', { number: place.number, total: place.total })}`}</span> : null;
}

/** A plan this long folds its finished steps; a shorter one shows them all. */
const FOLD_OVER = 8;

/**
 * The plan of the work that runs now, in the chat over the line that says what
 * it does: every step, a finished one checked. It is part of the
 * conversation: it scrolls with the messages and never covers one.
 */
export function PlanCard({ steps, className, onOpen }: { steps: readonly BotRunStep[]; className?: string; /** Opens the session that works. */ onOpen?: () => void }) {
  if (steps.length === 0) return null;
  return (
    <div data-testid="plan-card" className={cn('bg-secondary w-full rounded-2xl px-4 py-3', className)}>
      <BotTaskSteps steps={shownSteps({ status: 'running', steps })} fold={steps.length > FOLD_OVER} onOpenStep={onOpen} />
    </div>
  );
}

/** A quiet control of the line under a reply. */
export const QUIET_LINE =
  'text-muted-foreground hover:text-foreground data-[state=open]:text-foreground focus-visible:ring-ring duration-fast flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-md px-1 text-xs tabular-nums transition-colors outline-none focus-visible:ring-2';

/**
 * The one quiet line under a reply: "Done in 2m 14s · 4 steps", which opens
 * the steps again, or "Worked for 2m 14s" for work with no plan, which opens
 * the work itself. Then `children`: the sessions the reply brings together.
 */
export function ReplyFootLine({ work, onOpen, children }: { work?: FinishedWork; onOpen?: () => void; children?: ReactNode }) {
  const t = useTranslations('botPage.chat.progress');
  const row = 'flex max-w-full min-w-0 flex-wrap items-center gap-x-2 pl-3';
  if (!work) return children ? <div className={row}>{children}</div> : null;
  const time = elapsedWords(work.ms);
  if (work.steps.length === 0) {
    const words = (
      <>
        <ClockIcon aria-hidden className="size-3.5 shrink-0" />
        {t('workedFor', { time })}
      </>
    );
    return (
      <div className={row}>
        {onOpen ? (
          <button type="button" data-testid="finished-work" onClick={onOpen} className={QUIET_LINE}>
            {words}
          </button>
        ) : (
          <p data-testid="finished-work" className={cn(QUIET_LINE, 'pointer-events-none')}>{words}</p>
        )}
        {children}
      </div>
    );
  }
  return (
    <Disclosure transition={{ duration: 0.15, ease: 'easeOut' }}>
      <div className={row}>
        <DisclosureTrigger>
          <button type="button" data-testid="finished-work" className={cn(QUIET_LINE, 'group/done')}>
            <CaretRightIcon aria-hidden className="duration-fast size-3.5 shrink-0 transition-transform ease-out group-aria-expanded/done:rotate-90 motion-reduce:transition-none" />
            {`${t('doneIn', { time })} · ${t('steps', { count: work.steps.length })}`}
          </button>
        </DisclosureTrigger>
        {children}
      </div>
      <DisclosureContent contentClassName="pt-1 pb-1 pl-4">
        <BotTaskSteps steps={shownSteps({ status: 'done', steps: work.steps })} times onOpenStep={onOpen} />
      </DisclosureContent>
    </Disclosure>
  );
}
