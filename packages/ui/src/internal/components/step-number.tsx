import type { ReactNode } from 'react';

import { SolidCheckIcon } from '../icons/solid-check-icon';
import { cn } from '../lib/utils';

/**
 * The number in front of one step of a setup list. `now` is the step to do
 * next (solid), `later` waits (quiet), `done` turns into the green check. A
 * list with no progress to show (commands to run in order) leaves `state` out.
 * As tall as a `text-sm` line, so it lines up with the step's title.
 */
export function StepNumber({
  children,
  state = 'later',
  className,
}: {
  children: ReactNode;
  state?: 'done' | 'now' | 'later';
  className?: string;
}) {
  if (state === 'done') return <SolidCheckIcon className={cn('text-kortix-green size-5', className)} />;
  return (
    <span
      className={cn(
        'flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums',
        state === 'now' ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground',
        className,
      )}
    >
      {children}
    </span>
  );
}
