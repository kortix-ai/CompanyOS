'use client';

import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import { TextShimmer } from '../../primitives/text-shimmer';
import { cn } from '../../lib/utils';

/**
 * The one geometry every busy/starting row uses. The dot matrix and the orb
 * both sit inside the same 20px line box (`leading-5`) with the same vertical
 * padding, so a boot row and a live turn row have the same height and baseline
 * on every surface (KRTX-6060).
 */
export const SESSION_BUSY_ROW_CLASS =
  'text-muted-foreground flex w-full min-w-0 items-center gap-1.5 py-0.5 text-xs';

export function SessionBusyIndicator({
  statusText,
  elapsedLabel,
  retryLabel,
  sessionId,
  glyph,
  className,
}: {
  statusText?: string;
  /**
   * Live elapsed time for the current status, e.g. `"24s"`. Rendered beside the
   * phrase in its OWN non-animated span: it ticks once a second, and folding it
   * into `statusText` would replay the label change every second.
   */
  elapsedLabel?: string;
  retryLabel?: string;
  /**
   * Keys the dot-matrix glyph: each session hashes to its own variant
   * (`SessionDotMatrix`), stable for that session's whole life. Session-less
   * surfaces (home demo, debug harness) omit it and keep the default glyph.
   */
  sessionId?: string;
  /** Replaces the session's dot-matrix glyph (one host-chosen mark, same 14px slot). */
  glyph?: React.ReactNode;
  className?: string;
}): React.ReactElement | null {
  const retryText = retryLabel?.trim();
  const status = statusText?.trim();
  const elapsed = elapsedLabel?.trim();
  const label = retryText || status;

  // No honest label and no live clock: draw nothing. This component never
  // invents a status ("Thinking" / rotating filler) for a session that is only
  // booting or has a prompt waiting in the inbox.
  if (!label && !elapsed) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="session-busy-indicator"
      className={cn(SESSION_BUSY_ROW_CLASS, className)}
    >
      {glyph ?? <SessionDotMatrix sessionId={sessionId} size={14} className="shrink-0" />}
      <span className="relative min-w-0 flex-1" aria-hidden>
        {retryText ? (
          <span className="text-muted-foreground block truncate text-sm leading-5 tabular-nums">
            {label}
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            {label ? (
              <span className="relative block min-w-0 flex-1 overflow-hidden leading-5">
                <span className="block min-w-0 whitespace-nowrap">
                  <TextShimmer className="truncate align-middle text-sm leading-5">{label}</TextShimmer>
                </span>
              </span>
            ) : null}
            {elapsed ? (
              <span className="text-muted-foreground shrink-0 text-sm leading-5 tabular-nums">
                {elapsed}
              </span>
            ) : null}
          </span>
        )}
      </span>
      {label ? <span className="sr-only">{label}</span> : null}
    </div>
  );
}
