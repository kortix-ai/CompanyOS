'use client';

import type { ApiReviewWork, ApiReviewWorkEvent } from '@kortix/sdk';
import {
  ArrowCounterClockwiseIcon, ArrowUpIcon, ChatCircleIcon, CheckIcon,
  ClockCounterClockwiseIcon, QuestionIcon, UserIcon, UsersIcon, XIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from '../../i18n';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { agentDisplayName } from '@kortix/shared';
import { AgentMark } from '../../internal/components/agent-mark';
import { getFileIcon } from '../../files/project/components/file-icon';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { Avatar, AvatarFallback, AvatarImage } from '../../primitives/avatar';
import { Button } from '../../primitives/button';
import { Hint } from '../../primitives/hint';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { useUiViewerId } from '../../providers/ui-provider';
import { reviewFileLabel } from './review-file-label';

/** `label`: the output's own name (`reviewFileLabel`); without it the path shows. */
export function ReviewFile({ path, label }: { path: string; label?: string }) {
  const dot = path.lastIndexOf('.');
  const split = dot > path.lastIndexOf('/') + 1 && path.length - dot <= 10;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={path}>
      {getFileIcon(path)}
      {label ? (
        <span className="truncate">{label}</span>
      ) : (
        <span className="flex min-w-0">
          <span className="truncate">{split ? path.slice(0, dot) : path}</span>
          {split && <span className="shrink-0">{path.slice(dot)}</span>}
        </span>
      )}
    </span>
  );
}

const icons = {
  submitted: ArrowUpIcon,
  comment: ChatCircleIcon,
  ask: QuestionIcon,
  changes: ArrowCounterClockwiseIcon,
  approve: CheckIcon,
  reject: XIcon,
  takeover: UserIcon,
  reassign: UsersIcon,
  escalate: UsersIcon,
};

/** The name of the output a note is on, as its version called it. */
function labelOf(work: ApiReviewWork, event: ApiReviewWorkEvent) {
  const version = work.events.find((e) => e.revision === event.revision && e.files);
  const file = version?.files?.find((f) => f.path === event.anchor?.path);
  return file && reviewFileLabel(file);
}

function Timeline({ work, agent, onOpen, describe }: {
  work: ApiReviewWork;
  agent: string;
  onOpen: (event: ApiReviewWorkEvent) => void;
  describe: (anchor: NonNullable<ApiReviewWorkEvent['anchor']>) => string;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const locale = useLocale();
  const viewer = useUiViewerId();
  const { emailByUserId, avatarByUserId } = useAccountMembers(useBillingAccountId());
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const relative = new Intl.RelativeTimeFormat(locale, { style: 'short' });
  const name = (id: string) => emailByUserId.get(id)?.split('@')[0] || (viewer === id ? t('you') : t('reviewer'));
  return (
    <ol>
      {work.events.slice().reverse().map((event) => {
        const bot = event.agent_name || (event.kind === 'submitted' ? agent : undefined);
        const actor = bot ? agentDisplayName(bot) : name(event.actor_id);
        const identity = bot ? actor : emailByUserId.get(event.actor_id) || actor;
        const avatar = !bot && avatarByUserId.get(event.actor_id);
        const action = t(`event.${event.kind}`);
        const Icon = icons[event.kind];
        const time = new Date(event.at);
        const seconds = Math.max(0, Math.floor((now - time.getTime()) / 1000));
        const age = seconds < 60 ? relative.format(-seconds, 'second')
          : seconds < 3600 ? relative.format(-Math.floor(seconds / 60), 'minute')
          : seconds < 86400 ? relative.format(-Math.floor(seconds / 3600), 'hour')
          : relative.format(-Math.floor(seconds / 86400), 'day');
        const place = event.anchor && describe(event.anchor);
        return (
          <li key={event.id} className="relative flex gap-3 pb-5 text-sm last:pb-0 before:absolute before:inset-s-3 before:top-8 before:bottom-1 before:w-px before:bg-border last:before:hidden">
            <Hint label={identity + ' · ' + action + ' ' + t('version', { number: event.revision })} side="top">
              <span tabIndex={0} className="relative flex size-6 shrink-0 items-center justify-center rounded-md">
                {bot ? <AgentMark slug={bot} hint={false} /> : (
                  <Avatar size="sm">
                    {avatar && <AvatarImage src={avatar} alt="" />}
                    <AvatarFallback className="text-xs">{actor.slice(0, 1).toUpperCase()}</AvatarFallback>
                  </Avatar>
                )}
                <span className="bg-popover text-muted-foreground absolute -end-1 -bottom-1 rounded-full p-0.5">
                  <Icon weight="bold" className="size-3" />
                </span>
              </span>
            </Hint>
            <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium">{actor}</span>
                <time className="text-muted-foreground shrink-0 text-xs tabular-nums" dateTime={event.at} title={time.toLocaleString(locale)}>{age}</time>
              </div>
              <div className="text-muted-foreground text-xs">
                {action}{' '}
                <button type="button" onClick={() => onOpen(event)} className="text-foreground cursor-pointer underline-offset-2 hover:underline">
                  {t('version', { number: event.revision })}
                </button>
                {event.kind === 'reassign' && event.reviewer_id && ' → ' + name(event.reviewer_id)}
              </div>
              {event.feedback && <p className="whitespace-pre-wrap">{event.feedback}</p>}
              {event.anchor && (
                <Button variant="secondary" size="sm" className="max-w-full text-xs" onClick={() => onOpen(event)}>
                  <ReviewFile path={event.anchor.path} label={labelOf(work, event)} />
                  {place && <span className="max-w-1/2 truncate">{place}</span>}
                </Button>
              )}
              {event.delivery && !(event.delivery === 'pending' && event.revision < work.revision) && (
                <p className="text-muted-foreground text-xs">{t(`delivery.${event.delivery}`)}</p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function WorkActivity(props: React.ComponentProps<typeof Timeline>) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" aria-label={t('history')} className="shrink-0">
          <ClockCounterClockwiseIcon />
          <span className="hidden @sm:inline">{t('history')}</span>
          <span className="text-muted-foreground text-xs tabular-nums">{props.work.events.length}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={t('history')} className="w-96 max-w-[calc(100vw-2rem)] p-0">
        <div className="flex items-center justify-between border-b py-2 ps-4 pe-2">
          <h2 className="text-sm font-medium">{t('history')}</h2>
          <Button variant="ghost" size="icon-sm" aria-label={t('closeActivity')} onClick={() => setOpen(false)}><XIcon /></Button>
        </div>
        <div className="max-h-[60dvh] overflow-y-auto overscroll-contain p-4">
          <Timeline {...props} onOpen={(event) => {
            setOpen(false);
            props.onOpen(event);
          }} />
        </div>
      </PopoverContent>
    </Popover>
  );
}
