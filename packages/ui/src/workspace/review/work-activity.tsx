'use client';

import type { ApiReviewWork, ApiReviewWorkEvent } from '@kortix/sdk';
import {
  ArrowCounterClockwiseIcon, ArrowUpIcon, ChatCircleIcon, CheckIcon,
  HourglassIcon, QuestionIcon, UserIcon, UsersIcon, XIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from '../../i18n';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { agentDisplayName } from '@kortix/shared';
import { timeAgo } from '../../internal/lib/relative-time';
import { AgentMark } from '../../internal/components/agent-mark';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { cn } from '../../lib/utils';
import { Avatar, AvatarFallback, AvatarImage } from '../../primitives/avatar';
import { Button } from '../../primitives/button';
import { Hint } from '../../primitives/hint';
import { useUiViewerId } from '../../providers/ui-provider';
import { ReviewFile } from './review-file';

const icons = {
  submitted: ArrowUpIcon,
  comment: ChatCircleIcon,
  ask: QuestionIcon,
  changes: ArrowCounterClockwiseIcon,
  approve: CheckIcon,
  reject: XIcon,
  takeover: UserIcon,
  reassign: UsersIcon,
  assign_agent: UsersIcon,
  escalate: UsersIcon,
};

/** The output a note is on, as its version called it. */
function fileOf(work: ApiReviewWork, event: ApiReviewWorkEvent, path: string) {
  const version = work.events.find((e) => e.revision === event.revision && e.files);
  return version?.files?.find((file) => file.path === path) ?? { path };
}

/** One entry: who on the left, a line down to the entry before it. */
const ENTRY =
  'relative flex gap-3 pb-5 text-sm last:pb-0 before:absolute before:inset-s-3 before:top-8 before:bottom-1 before:w-px before:bg-border last:before:hidden';

/** Actions are written to follow a name; here they start their line. */
const sentence = (words: string) => words.charAt(0).toLocaleUpperCase() + words.slice(1);

/** What someone wrote. A long note folds to its first lines. */
function Note({ text }: { text: string }) {
  const t = useTranslations('goals');
  const [open, setOpen] = useState(false);
  const long = text.length > 160 || text.split('\n').length > 3;
  return (
    <div className="pt-0.5">
      <p className={cn('text-pretty whitespace-pre-wrap', long && !open && 'line-clamp-3')}>{text}</p>
      {long ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast cursor-pointer rounded-sm text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none"
        >
          {t(open ? 'showLess' : 'showMore')}
        </button>
      ) : null}
    </div>
  );
}

/** The newest entries that show before "more". */
const SHOWN = 5;

/** What has happened to this work, newest first, with what it waits for on top. */
export function WorkActivity({ work, agent, now: waitingFor, onOpen, describe }: {
  work: ApiReviewWork;
  agent: string;
  /** What the work waits for now. Absent: it is decided. */
  now?: string;
  onOpen: (event: ApiReviewWorkEvent) => void;
  describe: (anchor: NonNullable<ApiReviewWorkEvent['anchor']>) => string;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const [all, setAll] = useState(false);
  const events = work.events.slice().reverse();
  const shown = all ? events : events.slice(0, SHOWN);
  const locale = useLocale();
  const viewer = useUiViewerId();
  const { emailByUserId, avatarByUserId } = useAccountMembers(useBillingAccountId());
  // The ages move on by themselves while the page stays open.
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  const name = (id: string) => emailByUserId.get(id)?.split('@')[0] || (viewer === id ? t('you') : t('reviewer'));
  return (
    <section aria-label={t('history')} data-testid="work-activity" className="max-w-2xl space-y-3 pt-3">
    <h2 className="text-sm font-medium">{t('history')}</h2>
    <ol>
      {waitingFor ? (
        <li data-testid="work-activity-now" className={ENTRY}>
          <span className="text-muted-foreground flex size-6 shrink-0 items-center justify-center"><HourglassIcon className="size-4" /></span>
          <span className="text-muted-foreground min-w-0 flex-1 pt-0.5">{waitingFor}</span>
        </li>
      ) : null}
      {shown.map((event) => {
        const bot = event.agent_name || (event.kind === 'submitted' ? agent : undefined);
        const actor = bot ? agentDisplayName(bot) : name(event.actor_id);
        const identity = bot ? actor : emailByUserId.get(event.actor_id) || actor;
        const avatar = !bot && avatarByUserId.get(event.actor_id);
        const action = t(`event.${event.kind}`);
        const Icon = icons[event.kind];
        const time = new Date(event.at);
        const age = timeAgo(event.at, locale);
        const place = event.anchor && describe(event.anchor);
        return (
          <li key={event.id} className={ENTRY}>
            <Hint label={identity + ' · ' + action + ' ' + t('version', { number: event.revision })} side="top">
              <span tabIndex={0} className="relative flex size-6 shrink-0 items-center justify-center rounded-md">
                {bot ? <AgentMark slug={bot} hint={false} /> : (
                  <Avatar size="sm">
                    {avatar && <AvatarImage src={avatar} alt="" />}
                    <AvatarFallback className="text-xs">{actor.slice(0, 1).toUpperCase()}</AvatarFallback>
                  </Avatar>
                )}
                <span className="bg-background text-muted-foreground absolute -end-1 -bottom-1 rounded-full p-0.5">
                  <Icon weight="bold" className="size-3" />
                </span>
              </span>
            </Hint>
            <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
              <p className="text-muted-foreground flex items-baseline justify-between gap-3 pt-0.5">
                <span className="text-foreground min-w-0 truncate font-medium" title={identity}>{actor}</span>
                <time className="shrink-0 text-xs tabular-nums" dateTime={event.at} title={time.toLocaleString(locale)}>{age}</time>
              </p>
              <p className="text-muted-foreground">
                {sentence(action)}{' '}
                <button type="button" onClick={() => onOpen(event)} className="text-foreground cursor-pointer underline-offset-2 hover:underline">
                  {t('version', { number: event.revision })}
                </button>
                {event.kind === 'reassign' && event.reviewer_id && ' → ' + name(event.reviewer_id)}
                {event.kind === 'assign_agent' && event.reviewer_agent && ' → ' + agentDisplayName(event.reviewer_agent)}
              </p>
              {event.feedback && <Note text={event.feedback} />}
              {event.anchor && (
                <Button variant="secondary" size="sm" className="max-w-full text-xs" onClick={() => onOpen(event)}>
                  <ReviewFile file={fileOf(work, event, event.anchor.path)} />
                  {place && <span className="max-w-1/2 truncate">{place}</span>}
                </Button>
              )}
              {/* A note that arrived needs no line; one that waits or failed does. */}
              {event.delivery && event.delivery !== 'sent' && !(event.delivery === 'pending' && event.revision < work.revision) && (
                <p className="text-muted-foreground text-xs">{t(`delivery.${event.delivery}`)}</p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
    {events.length > shown.length ? (
      <Button variant="ghost" className="text-muted-foreground -ms-1.5" onClick={() => setAll(true)}>
        {tPage('more', { count: events.length - shown.length })}
      </Button>
    ) : null}
    </section>
  );
}

