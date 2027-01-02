'use client';

import type { ChangeRequest } from '@kortix/sdk';
import { ArrowUUpLeftIcon, GitMergeIcon, GitPullRequestIcon, type Icon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../lib/utils';
import { STATUS_TEXT, type StatusTone } from '../../primitives/status';
import { changeRequestOutcome, type ChangeRequestOutcome } from '../lib/change-request-outcome';

/** A held request is open: it waits for a person. */
const STATE: Record<ChangeRequestOutcome['kind'], { translationKey: 'open' | 'checking' | 'merged' | 'reverted' | 'closed'; icon: Icon; tone: StatusTone }> = {
  open: { translationKey: 'open', icon: GitPullRequestIcon, tone: 'success' },
  held: { translationKey: 'open', icon: GitPullRequestIcon, tone: 'success' },
  checking: { translationKey: 'checking', icon: GitPullRequestIcon, tone: 'success' },
  merged: { translationKey: 'merged', icon: GitMergeIcon, tone: 'merged' },
  reverted: { translationKey: 'reverted', icon: ArrowUUpLeftIcon, tone: 'warning' },
  closed: { translationKey: 'closed', icon: GitPullRequestIcon, tone: 'destructive' },
};

/** What happened to a change request: its word, icon and tone. */
export function useChangeRequestState(cr: ChangeRequest): { label: string; icon: Icon; tone: StatusTone } {
  const t = useTranslations('markdownChangeRequestLinks');
  const { translationKey, icon, tone } = STATE[changeRequestOutcome(cr).kind];
  return { label: t(translationKey), icon, tone };
}

/** What happened to a change request, as its icon: green while open, purple once merged, orange when undone, red when closed. */
export function ChangeRequestGlyph({ cr, className }: { cr: ChangeRequest; className?: string }) {
  const { icon: Glyph, tone } = STATE[changeRequestOutcome(cr).kind];
  return <Glyph aria-hidden className={cn('size-4 shrink-0', STATUS_TEXT[tone], className)} />;
}
