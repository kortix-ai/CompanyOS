'use client';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import Loading from '../../primitives/loading';
import { SESSION_BUSY_ROW_CLASS } from './session-busy-indicator';

/**
 * The honest boot row: a plain spinner and "Starting…". It is NOT the agent's
 * busy animation (no dot matrix, no orb, no shimmer, no rotating copy) because
 * nothing has started thinking yet — the sandbox is coming up or the prompt is
 * waiting in the inbox. Same row geometry as the live busy row, so handing
 * over to real agent state does not move by a pixel.
 */
export function SessionStartingIndicator({ className }: { className?: string }): React.ReactElement {
  const t = useTranslations('sessionUi.turn');
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="session-starting-indicator"
      className={cn(SESSION_BUSY_ROW_CLASS, className)}
    >
      <Loading variant="spokes" className="size-3.5 shrink-0 motion-reduce:animate-none" />
      <span className="text-muted-foreground block min-w-0 flex-1 truncate text-sm leading-5">
        {t('starting')}
      </span>
    </div>
  );
}
