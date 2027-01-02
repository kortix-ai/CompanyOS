'use client';

import { getLinkPreview, type LinkDetails } from '@kortix/sdk';
import {
  CircleDashedIcon,
  CircleHalfIcon,
  CircleIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  ProhibitIcon,
  RecordIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import type { ComponentType } from 'react';

import { useNearViewport } from '../hooks/use-near-viewport';
import { SolidCheckIcon } from '../internal/icons/solid-check-icon';
import { cn } from '../lib/utils';
import { STATUS_TEXT, type StatusTone } from '../primitives/status';
import { useSessionIds } from '../providers/session-ids';

/** `viewer` also asks the reader's own connectors, so only an open card reads it, never a link on screen. */
type Depth = 'public' | 'viewer';

export const linkDetailsKey = (projectId: string | undefined, href: string, depth: Depth) =>
  ['link-details', projectId, href, depth] as const;

/**
 * The record an app link names. `read` is the depth this caller
 * asks for itself. What the other depth has already answered is shared, so a
 * link and its card read a public record once. An API that predates `details`
 * answers without it, which reads as no record.
 */
export function useLinkDetails(href: string, read: Depth | null): { details: LinkDetails | null; pending: boolean } {
  const { projectId } = useSessionIds();
  const query = (depth: Depth, enabled: boolean) => ({
    queryKey: linkDetailsKey(projectId, href, depth),
    queryFn: async () => (await getLinkPreview(projectId!, href, { details: depth })).details ?? null,
    enabled: enabled && !!projectId,
    staleTime: 60_000,
    retry: false,
  });
  const open = useQuery(query('public', read === 'public'));
  const own = useQuery(query('viewer', read === 'viewer' && !open.data));
  return { details: own.data ?? open.data ?? null, pending: own.isLoading };
}

type StateType = NonNullable<LinkDetails['state']>['type'];

/** Green while open, purple once merged, red when closed, as a change request. Linear's own steps keep theirs. */
const STATE: Record<StateType, { tone: StatusTone; icon: Icon | ComponentType<{ className?: string }> }> = {
  open: { tone: 'success', icon: GitPullRequestIcon },
  draft: { tone: 'neutral', icon: GitPullRequestIcon },
  merged: { tone: 'merged', icon: GitMergeIcon },
  closed: { tone: 'destructive', icon: GitPullRequestIcon },
  triage: { tone: 'neutral', icon: CircleDashedIcon },
  backlog: { tone: 'neutral', icon: CircleDashedIcon },
  unstarted: { tone: 'neutral', icon: CircleIcon },
  started: { tone: 'info', icon: CircleHalfIcon },
  completed: { tone: 'success', icon: SolidCheckIcon },
  canceled: { tone: 'neutral', icon: ProhibitIcon },
};

export function linkStateLook({ kind, state }: Pick<LinkDetails, 'kind' | 'state'>) {
  if (!state) return null;
  const look = STATE[state.type] ?? STATE.unstarted;
  if (kind !== 'issue') return look;
  if (state.type === 'open') return { ...look, icon: RecordIcon };
  // A GitHub issue that is done has the purple of a merge.
  return state.type === 'completed' ? { ...look, tone: 'merged' as const } : look;
}

/** A pull request link's mark in the colour of its state. It reads once the link is near the screen. */
export function PullRequestMark({ href }: { href: string }) {
  const [nearRef, near] = useNearViewport<Element>();
  const look = linkStateLook(useLinkDetails(href, near ? 'public' : null).details ?? { kind: 'pull_request', state: null });
  const Glyph = look?.icon ?? GitPullRequestIcon;
  return (
    <span ref={nearRef} className="block size-full">
      <Glyph className={cn('block size-full', STATUS_TEXT[look?.tone ?? 'neutral'])} />
    </span>
  );
}
