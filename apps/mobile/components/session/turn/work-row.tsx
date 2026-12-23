/**
 * Settled turn's Signature Work Ledger row (`Worked 42s · 5 steps ›`).
 *
 * Quiet monochrome row: verb in Roobert Medium + tabular Roobert Mono duration
 * and step count, trailing caret. Tapping opens the activity stepper sheet.
 */

import { Pressable, StyleSheet, View } from 'react-native';
import { workedForLabel } from '@kortix/sdk';
import { Text } from '@/components/ui/text';
import { CaretDownIcon, CaretRightIcon } from '@/lib/icons';
import { FONT_MEDIUM, monoFont, TURN_SPACE, TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';

function formatWorkLedgerParts(
  label: string | undefined,
  durationMs: number | null,
  stepCount: number | undefined,
): { verb: string; meta: string | null; a11y: string } {
  const stepText = stepCount && stepCount > 0 ? `${stepCount} ${stepCount === 1 ? 'step' : 'steps'}` : null;
  if (label) {
    return { verb: label, meta: null, a11y: label };
  }
  const raw = workedForLabel(durationMs);
  const durMatch = /^Worked\s+for\s+(.+)$/.exec(raw);
  if (durMatch) {
    const meta = stepText ? `${durMatch[1]} · ${stepText}` : durMatch[1];
    return { verb: 'Worked', meta, a11y: `Worked ${meta}` };
  }
  if (stepText) {
    return { verb: raw, meta: stepText, a11y: `${raw} · ${stepText}` };
  }
  return { verb: raw, meta: null, a11y: raw };
}

export function WorkRow({
  label,
  durationMs,
  stepCount,
  open,
  onPress,
}: {
  /** The row's words in place of "Worked …": an agent run's (`sessionLogAgentRunLabel`, KRTX-4732). */
  label?: string;
  /** `turnDurationMs(turn)`; `null` reads "Worked". */
  durationMs: number | null;
  /** Number of folded work steps to display alongside duration in mono. */
  stepCount?: number;
  /** An agent run's fold state. Omitted: the row opens the activity sheet (`onPress`). */
  open?: boolean;
  onPress: () => void;
}) {
  const palette = useTurnPalette();
  const Caret = open ? CaretDownIcon : CaretRightIcon;
  const { verb, meta, a11y } = formatWorkLedgerParts(label, durationMs, stepCount);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={open === undefined ? undefined : { expanded: open }}
      accessibilityHint={open === undefined ? 'Opens the activity' : undefined}
      hitSlop={WORK_ROW_HIT_SLOP}
      onPress={onPress}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: TURN_SPACE.gap1_5,
        ...(open && {
          paddingBottom: TURN_SPACE.gap2,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: palette.border,
        }),
      }}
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
              color: palette.mutedForeground,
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
      <Caret size={TURN_SPACE.caret} color={palette.muted40} />
    </Pressable>
  );
}

const TABULAR = { fontVariant: ['tabular-nums' as const] };
/** Expands the 20pt summary row to a >=44pt vertical touch target. */
const WORK_ROW_HIT_SLOP = { top: 12, bottom: 12 } as const;
