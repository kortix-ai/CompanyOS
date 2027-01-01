'use client';

import type { ReactElement, ReactNode } from 'react';

import { HoverCard, HoverCardContent, HoverCardTrigger } from '../primitives/hover-card';
import { InlineMeta } from '../primitives/inline-meta';
import { StatusBadge, type StatusTone } from '../primitives/status';

/**
 * The one look of a link's hover card, for an app's link and a Kortix link
 * alike: the title first, then where it is, what it says, who and how much,
 * and its state. Information only: the link itself opens the page, and a card
 * that closes on Tab cannot hold controls.
 */
export function LinkHoverCard({ card, children }: { card: ReactNode; /** The link's own element: the trigger merges into it. */ children: ReactElement }) {
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent side="bottom" align="start" sideOffset={6} animated={false} className="w-fit max-w-[min(24rem,calc(100vw-2rem))] text-xs">
        {card}
      </HoverCardContent>
    </HoverCard>
  );
}

export function CardTitle({ children }: { children: ReactNode }) {
  return <p className="text-foreground line-clamp-3 text-sm font-medium text-pretty break-words">{children}</p>;
}

export function CardReference({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-0.5 truncate tabular-nums">{children}</p>;
}

/** What a link's record says. An empty part takes no line. */
export type LinkRecord = {
  title: string;
  /** The kind of thing and its own address: `Google Doc`, `Change request #12`, `File · Company/Plans`. */
  reference: ReactNode;
  description?: string | null;
  /** Who, when and how much, in that order. */
  facts?: ReactNode[];
  /** Its state: the glyph takes the tone, the word stays ink. */
  state?: { tone: StatusTone; label: string; glyph: ReactNode } | null;
  /** One more line under the facts. */
  more?: ReactNode;
};

export function LinkCard({ title, reference, description, facts, state, more }: LinkRecord) {
  const shown = facts?.filter(Boolean) ?? [];
  return (
    <div>
      <CardTitle>{title}</CardTitle>
      <CardReference>{reference}</CardReference>
      {description?.trim() ? <p className="text-muted-foreground mt-2 line-clamp-3 text-pretty break-words">{description.trim()}</p> : null}
      {shown.length ? <InlineMeta className="mt-3 gap-y-1 tabular-nums">{shown}</InlineMeta> : null}
      {more}
      {state ? (
        <StatusBadge tone={state.tone} className={state.tone === 'neutral' ? 'bg-muted mt-3' : 'mt-3'}>
          {state.glyph}
          {state.label}
        </StatusBadge>
      ) : null}
    </div>
  );
}
