/**
 * SessionBusyIndicator — quiet monochrome status line shown only before a turn
 * has an activity step burst or streaming reply text, or while a retry waits.
 *
 * No dot matrix (`SessionDotMatrix`) and no shimmer sweep: once tool steps
 * begin, the Signature Work Ledger (`Working · N steps ›`) owns progress, and
 * once reply prose streams, no trailing status line competes with the text.
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import type { SessionLogBlock } from '@kortix/sdk';
import { busyStatusText } from '@/lib/session/turn-body';

import { Text } from '@/components/ui/text';
import { FONT_MEDIUM, monoFont, TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';
import {
  BUSY_DEFAULT_STATUS,
  busyStatusLabels,
  statusElapsedFrame,
  statusThrottleDecision,
} from '@/lib/session/busy-status';
import { webSpace } from '@/lib/session/user-message';

interface SessionBusyIndicatorProps {
  /** The live status phrase. Empty → "Thinking". */
  statusText?: string;
  /** Time on the current status, e.g. "24s". */
  elapsedLabel?: string;
  /** Set while a retry is scheduled ("Waiting to retry"); replaces the label. */
  retryLabel?: string;
  /** Kept for caller compatibility. */
  sessionId?: string;
  style?: StyleProp<ViewStyle>;
}

function SessionBusyIndicatorImpl({ statusText, elapsedLabel, retryLabel, style }: SessionBusyIndicatorProps) {
  const palette = useTurnPalette();
  const retryText = retryLabel?.trim();
  const status = statusText?.trim();
  const elapsed = elapsedLabel?.trim();
  const label = retryText || status || BUSY_DEFAULT_STATUS;

  return (
    <View
      testID="session-busy-indicator"
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      style={[
        {
          flexDirection: 'row',
          alignItems: 'center',
          alignSelf: 'stretch',
          minWidth: 0,
          gap: webSpace(1.5),
          paddingVertical: webSpace(0.5),
        },
        style,
      ]}
    >
      <Text
        variant="muted"
        numberOfLines={1}
        style={[
          TURN_TYPE.sm,
          {
            flexShrink: 1,
            fontFamily: FONT_MEDIUM,
            color: retryText ? palette.muted70 : palette.mutedForeground,
          },
        ]}
      >
        {label}
      </Text>
      {!retryText && elapsed ? (
        <Text
          variant="muted"
          style={[
            TURN_TYPE.xs,
            {
              flexShrink: 0,
              fontFamily: monoFont,
              color: palette.muted70,
              fontVariant: ['tabular-nums'],
            },
          ]}
        >
          {elapsed}
        </Text>
      ) : null}
    </View>
  );
}

export const SessionBusyIndicator = memo(SessionBusyIndicatorImpl);
SessionBusyIndicator.displayName = 'SessionBusyIndicator';

/**
 * Busy status throttle and stall clock for one turn.
 */
export function useTurnBusyStatus({
  blocks,
  working,
  hasAssistantContent,
}: {
  /** Every reply block of the turn, reasoning included (its text never shows). */
  blocks: ReadonlyArray<SessionLogBlock>;
  working: boolean;
  hasAssistantContent: boolean;
}): { statusText: string | undefined; elapsedLabel: string | undefined } {
  const rawStatus = useMemo(
    () => (working && hasAssistantContent ? busyStatusText(blocks) : ''),
    [blocks, working, hasAssistantContent],
  );
  const [mountedAt] = useState(() => Date.now());
  const lastChangeRef = useRef(mountedAt);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const [throttledStatus, setThrottledStatus] = useState('');

  useEffect(() => {
    const decision = statusThrottleDecision({
      rawStatus,
      throttledStatus,
      lastChangeAtMs: lastChangeRef.current,
      nowMs: Date.now(),
    });
    if (decision.type === 'keep') return;
    if (decision.type === 'apply') {
      setThrottledStatus(rawStatus);
      lastChangeRef.current = Date.now();
      return;
    }
    const timer = setTimeout(() => {
      setThrottledStatus(busyStatusText(blocksRef.current));
      lastChangeRef.current = Date.now();
    }, decision.delayMs);
    return () => clearTimeout(timer);
  }, [blocks, rawStatus, throttledStatus]);

  const [elapsedState, setElapsedState] = useState(() =>
    statusElapsedFrame(undefined, { status: throttledStatus, working, nowMs: Date.now() }),
  );
  useEffect(() => {
    const update = () =>
      setElapsedState((previous) =>
        statusElapsedFrame(previous, { status: throttledStatus, working, nowMs: Date.now() }),
      );
    update();
    if (!working) return;
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [working, throttledStatus]);

  const elapsedMs =
    elapsedState.status === throttledStatus && elapsedState.working === working ? elapsedState.elapsedMs : 0;
  const { phrase, elapsedLabel } = busyStatusLabels({ throttledStatus, working, elapsedMs });
  return { statusText: phrase || undefined, elapsedLabel };
}
