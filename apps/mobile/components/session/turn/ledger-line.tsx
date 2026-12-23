/**
 * The one line a turn's agent work reads as: words, caret
 * (`Working ›`, `Worked 42s ›`). No icon and no step count.
 *
 * One size, one weight (Roobert Medium) and one colour for the whole line. The
 * live burst row and the settled turn's row both draw it, so they never differ.
 */

import { View } from 'react-native';
import { Text } from '@/components/ui/text';
import type { AppIcon } from '@/lib/icons';
import { FONT_MEDIUM, TURN_SPACE, TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';

export function LedgerLine({
  caret: Caret,
  text,
  running = false,
}: {
  caret: AppIcon;
  text: string;
  /** Live work reads in the foreground colour; settled work is muted. */
  running?: boolean;
}) {
  const palette = useTurnPalette();
  const color = running ? palette.foreground : palette.mutedForeground;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: TURN_SPACE.gap1_5 }}>
      <Text
        variant="muted"
        numberOfLines={1}
        style={[TURN_TYPE.sm, { flexShrink: 1, fontFamily: FONT_MEDIUM, fontVariant: ['tabular-nums'], color }]}
      >
        {text}
      </Text>
      <Caret size={TURN_SPACE.caret} color={color} />
    </View>
  );
}
