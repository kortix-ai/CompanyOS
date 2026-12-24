'use client';

import type { ChangeRequest } from '@kortix/sdk';
import { ArrowUUpLeftIcon, GitMergeIcon, GitPullRequestIcon, type Icon } from '@phosphor-icons/react';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../internal/lib/utils';
import { STATUS_TEXT, type StatusTone } from '../../../primitives/status';
import { changeRequestOutcome, type ChangeRequestOutcome } from '../change-request-outcome';

/** A held request is open: it waits for a person. */
const STATE: Record<ChangeRequestOutcome['kind'], { label: 'open' | 'checking' | 'merged' | 'reverted' | 'closed'; icon: Icon; tone: StatusTone }> = {
  open: { label: 'open', icon: GitPullRequestIcon, tone: 'info' },
  held: { label: 'open', icon: GitPullRequestIcon, tone: 'info' },
  checking: { label: 'checking', icon: GitPullRequestIcon, tone: 'info' },
  merged: { label: 'merged', icon: GitMergeIcon, tone: 'success' },
  reverted: { label: 'reverted', icon: ArrowUUpLeftIcon, tone: 'warning' },
  closed: { label: 'closed', icon: GitPullRequestIcon, tone: 'neutral' },
};

/** The word for what happened to a change request. */
export function useChangeRequestState(cr: ChangeRequest): string {
  return useTranslations('markdownChangeRequestLinks')(STATE[changeRequestOutcome(cr).kind].label);
}

/** What happened to a change request, as its icon: blue while open, green once merged, orange when undone, grey when dismissed. */
export function ChangeRequestGlyph({ cr, className }: { cr: ChangeRequest; className?: string }) {
  const { icon: Glyph, tone } = STATE[changeRequestOutcome(cr).kind];
  return <Glyph aria-hidden className={cn('size-4 shrink-0', STATUS_TEXT[tone], className)} />;
}
