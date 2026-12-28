'use client';

import type { BotRunStep } from '@kortix/sdk';
import { ArrowUpRightIcon, CaretDownIcon, CaretRightIcon, ClockIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import Hint from '../../primitives/hint';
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

/** Set while this browser keeps the whole plan open over the message box; one line otherwise. */
const OPEN_KEY = 'kortix:agent-plan-open:v1';
const readFolded = () => {
  try {
    return globalThis.localStorage?.getItem(OPEN_KEY) !== '1';
  } catch {
    return true;
  }
};

/**
 * The plan of the work that runs now, docked over the message box: what is
 * done, what it works on and what comes next stay in view however far the
 * chat is scrolled. One line, "Next: Check the totals · 2 of 4"; a click opens
 * the whole list upward, and this browser keeps the choice. It goes when the
 * work ends or has no plan.
 */
export function PlanBar({ steps, onOpen }: { steps: readonly BotRunStep[]; /** Opens the session that works. */ onOpen?: () => void }) {
  const t = useTranslations('botPage.chat.progress');
  const tChat = useTranslations('botPage.chat');
  const [folded, setFolded] = useState(readFolded);
  const place = planPlace(steps);
  if (!place) return null;
  const fold = (next: boolean) => {
    setFolded(next);
    try {
      globalThis.localStorage?.setItem(OPEN_KEY, next ? '0' : '1');
    } catch {
      // Storage blocked: the choice lasts until reload.
    }
  };
  const line = place.next ? t('next', { title: place.next }) : t('last', { title: place.current });
  return (
    <section data-testid="plan-bar" aria-label={t('plan')} className="bg-card mb-1.5 flex flex-col rounded-2xl border">
      {folded ? null : (
        <div className="max-h-56 overflow-y-auto px-3 pt-2.5 pb-1">
          <BotTaskSteps steps={shownSteps({ status: 'running', steps })} fold />
        </div>
      )}
      <div className="flex h-9 items-center gap-1 pr-1 pl-3">
        <button
          type="button"
          aria-expanded={!folded}
          onClick={() => fold(!folded)}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast flex min-w-0 flex-1 items-center gap-2 rounded-lg text-left text-sm transition-colors outline-none focus-visible:ring-2"
        >
          <CaretDownIcon aria-hidden className={cn('duration-fast size-3.5 shrink-0 transition-transform ease-out motion-reduce:transition-none', folded && 'rotate-180')} />
          <span className="min-w-0 truncate" title={line}>
            {line}
          </span>
          <span className="shrink-0 text-xs whitespace-nowrap tabular-nums">{t('place', { number: place.number, total: place.total })}</span>
        </button>
        {onOpen ? (
          <Hint label={tChat('viewWork')} side="top">
            <Button variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-foreground" aria-label={tChat('viewWork')} onClick={onOpen}>
              <ArrowUpRightIcon />
            </Button>
          </Hint>
        ) : null}
      </div>
    </section>
  );
}

const QUIET_LINE =
  'text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-md px-1 text-xs tabular-nums transition-colors outline-none focus-visible:ring-2';

/**
 * Under the last answer of finished work: "Done in 2m 14s · 4 steps", which
 * opens the steps again, or "Worked for 2m 14s" for work with no plan, which
 * opens the work itself.
 */
export function FinishedWorkLine({ work, onOpen }: { work: FinishedWork; onOpen?: () => void }) {
  const t = useTranslations('botPage.chat.progress');
  const time = elapsedWords(work.ms);
  if (work.steps.length === 0) {
    const words = (
      <>
        <ClockIcon aria-hidden className="size-3.5 shrink-0" />
        {t('workedFor', { time })}
      </>
    );
    return onOpen ? (
      <button type="button" data-testid="finished-work" onClick={onOpen} className={QUIET_LINE}>
        {words}
      </button>
    ) : (
      <p data-testid="finished-work" className={cn(QUIET_LINE, 'pointer-events-none')}>{words}</p>
    );
  }
  return (
    <Disclosure transition={{ duration: 0.15, ease: 'easeOut' }}>
      <DisclosureTrigger>
        <button type="button" data-testid="finished-work" className={cn(QUIET_LINE, 'group/done')}>
          <CaretRightIcon aria-hidden className="duration-fast size-3.5 shrink-0 transition-transform ease-out group-aria-expanded/done:rotate-90 motion-reduce:transition-none" />
          {`${t('doneIn', { time })} · ${t('steps', { count: work.steps.length })}`}
        </button>
      </DisclosureTrigger>
      <DisclosureContent contentClassName="pt-1 pb-1 pl-1">
        <BotTaskSteps steps={shownSteps({ status: 'done', steps: work.steps })} times onOpenStep={onOpen} />
      </DisclosureContent>
    </Disclosure>
  );
}
