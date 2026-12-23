/**
 * One burst — Signature Work Ledger row (`Working · 5 steps ›`, `Completed 5 steps ›`).
 *
 * Verb in Roobert Medium + tabular Roobert Mono step count, zero shimmer and
 * zero dot-matrix noise. Tapping opens the activity stepper sheet.
 */

import { memo, useCallback, useEffect, useMemo } from 'react';
import { Pressable, View } from 'react-native';
import { sessionLogBurstWorkLabel, type SessionLogBlock } from '@kortix/sdk';
import { Text } from '@/components/ui/text';
import { CaretRightIcon } from '@/lib/icons';
import { burstView, samePartsList } from '@/lib/session/activity';
import { ownsBurst } from '@/lib/session/activity-sheet';
import { useActivitySheetStore } from '@/lib/session/activity-sheet-store';
import { FONT_MEDIUM, monoFont, TURN_SPACE, TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';
import type { PermissionReply } from '@/components/session/tool/tool-part-renderer';
import type { ActivityContextValue } from '@/lib/session/activity-sheet-store';

/**
 * Splits a ledger label into its human verb ("Working", "Completed") and its
 * trailing numeric/tabular telemetry ("5 steps", "3 of 5 steps · 1 failed").
 */
export function splitLedgerTitle(title: string): { verb: string; meta: string | null } {
  const dot = title.indexOf(' · ');
  if (dot > 0) {
    return { verb: title.slice(0, dot), meta: title.slice(dot + 3) };
  }
  const completedMatch = /^(Completed)\s+(.+)$/.exec(title);
  if (completedMatch) {
    return { verb: completedMatch[1], meta: completedMatch[2] };
  }
  return { verb: title, meta: null };
}

interface ActivityBurstProps {
  segment: { kind: 'burst'; blocks: SessionLogBlock[] };
  /** The owning turn is still working (web `working`). */
  turnLive: boolean;
  /** Last segment in the turn — stays running across SSE gaps between tool calls. */
  isTrailing?: boolean;
  sessionId?: string;
  onOpenFile?: (path: string) => void;
  toDisplayPath?: (path: string) => string;
  onPermissionReply?: (requestId: string, reply: PermissionReply) => void;
  /** In a turn's work half (an opened agent-run fold): the line names the work (`sessionLogBurstWorkLabel`), not the step count. */
  inFold?: boolean;
}

function ActivityBurstImpl({
  segment,
  turnLive,
  isTrailing = false,
  sessionId,
  onOpenFile,
  toDisplayPath,
  onPermissionReply,
  inFold = false,
}: ActivityBurstProps) {
  const palette = useTurnPalette();
  const { blocks } = segment;
  const view = useMemo(() => burstView(blocks, turnLive, isTrailing), [blocks, turnLive, isTrailing]);
  const ownsSheet = useActivitySheetStore((state) => state.sheet !== null && ownsBurst(state.sheet.blockIds, blocks));

  const context = useMemo<ActivityContextValue>(
    () => ({ sessionId, turnLive, onOpenFile, toDisplayPath, onPermissionReply }),
    [sessionId, turnLive, onOpenFile, toDisplayPath, onPermissionReply],
  );

  useEffect(() => {
    if (ownsSheet) useActivitySheetStore.getState().sync(blocks, view, context);
  }, [ownsSheet, blocks, view, context]);

  const openSheet = useCallback(() => useActivitySheetStore.getState().show(blocks, view, context), [blocks, view, context]);

  const title = useMemo(() => (inFold && !view.running ? sessionLogBurstWorkLabel(blocks) : view.title), [inFold, view, blocks]);
  const { verb, meta } = useMemo(() => splitLedgerTitle(title), [title]);

  if (view.hidden) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint="Opens the activity"
      hitSlop={BURST_HIT_SLOP}
      onPress={openSheet}
      style={{ flexDirection: 'row', alignItems: 'center', gap: TURN_SPACE.gap1_5 }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'baseline', flexShrink: 1, minWidth: 0, gap: 6 }}>
        <Text
          variant="muted"
          numberOfLines={1}
          style={[
            TURN_TYPE.sm,
            {
              flexShrink: meta ? 0 : 1,
              fontFamily: FONT_MEDIUM,
              color: view.running ? palette.foreground80 : palette.mutedForeground,
            },
          ]}
        >
          {verb}
        </Text>
        {meta ? (
          <>
            <Text variant="muted" style={[TURN_TYPE.xs, { color: palette.muted40 }]}>
              ·
            </Text>
            <Text
              variant="muted"
              numberOfLines={1}
              style={[
                TURN_TYPE.xs,
                TABULAR,
                {
                  flexShrink: 1,
                  fontFamily: monoFont,
                  color: palette.muted70,
                },
              ]}
            >
              {meta}
            </Text>
          </>
        ) : null}
      </View>
      <CaretRightIcon size={TURN_SPACE.caret} color={palette.muted40} />
    </Pressable>
  );
}

const TABULAR = { fontVariant: ['tabular-nums' as const] };
/** Expands the 20pt summary row to a >=44pt vertical touch target. */
const BURST_HIT_SLOP = { top: 12, bottom: 12 } as const;

/** `segment.blocks` is a fresh array per frame while a turn streams — compare element-wise. */
export const ActivityBurst = memo(
  ActivityBurstImpl,
  (a, b) =>
    a.turnLive === b.turnLive &&
    a.isTrailing === b.isTrailing &&
    a.sessionId === b.sessionId &&
    a.onOpenFile === b.onOpenFile &&
    a.toDisplayPath === b.toDisplayPath &&
    a.onPermissionReply === b.onPermissionReply &&
    a.inFold === b.inFold &&
    samePartsList(a.segment.blocks, b.segment.blocks),
);
ActivityBurst.displayName = 'ActivityBurst';
