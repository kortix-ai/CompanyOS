/**
 * The markdown text node and the external-link opener, shared by every
 * markdown renderer module (KRTX-1292: moved out of `selectable-markdown.tsx`
 * so the table and selection-fallback renderers import them without a cycle
 * through the main module).
 */
import { createContext, useContext, useMemo } from 'react';
// Namespace import for `Text` / `UIManager`: component tests that mock
// `react-native` with only the names their own graph uses still load this
// module safely. `Platform` is imported directly for Metro platform shaking.
import * as RN from 'react-native';
import { Platform, type StyleProp, type TextProps, type TextStyle } from 'react-native';
import type { CodeLine } from '@/lib/highlight/shiki';
import { StreamingBlockContext } from '@/components/markdown/markdown-streaming-context';

/**
 * The running iOS binary has `react-native-uitextview`'s native view. An OTA
 * update or Expo Go session runs without it: there, selectable non-interactive
 * prose renders inside a read-only multiline `TextInput` (native UIKit
 * `UITextView`) so users still get drag selection handles and the full edit
 * menu (`Copy | Select All | Look Up | Translate`) instead of RN `Text`'s
 * single-block Copy popover.
 */
export const IOS_TEXT_VIEW =
  Platform.OS === 'ios' && Boolean(RN.UIManager?.hasViewManagerConfig?.('RNUITextView'));

/**
 * True when nested inside a read-only iOS fallback `TextInput`: nested
 * `MarkdownText` spans render as plain `RN.Text` children so Fabric's
 * `BaseTextInputShadowNode` builds one rich `NSAttributedString`.
 */
const IosFallbackInputContext = createContext(false);

const READONLY_TEXT_INPUT_STYLE: TextStyle = {
  padding: 0,
  paddingTop: 0,
  paddingBottom: 0,
  paddingHorizontal: 0,
  paddingVertical: 0,
  margin: 0,
  backgroundColor: 'transparent',
};

let cachedUITextView: typeof import('react-native-uitextview').UITextView | null = null;
function getUITextView() {
  if (!cachedUITextView) {
    cachedUITextView = (
      require('react-native-uitextview') as typeof import('react-native-uitextview')
    ).UITextView;
  }
  return cachedUITextView;
}

export interface MarkdownTextProps extends TextProps {
  /**
   * On iOS runtimes without `RNUITextView` (e.g. Expo Go), use a read-only
   * multiline `TextInput` (native `UITextView`) for true range selection
   * handles when `selectable` is true and there are no tappable links inside.
   */
  iosFallbackTextInput?: boolean;
}

/**
 * Every text node of the markdown. On iOS it is a `UITextView`: the outermost
 * one is the selectable view, nested ones are its styled spans, so every text
 * rule must use this and never `RNText`. While the enclosing tail block is
 * actively streaming (`StreamingBlockContext`), renders plain non-selectable
 * `RNText` to avoid 20Hz UIKit TextKit relayouts, then swaps cleanly to
 * selectable `UITextView` once the block settles. Elsewhere it is React
 * Native's `Text`, which reads `selectable` from the outermost node only.
 */
export function MarkdownText({ iosFallbackTextInput = false, ...props }: MarkdownTextProps) {
  const isStreamingBlock = useContext(StreamingBlockContext);
  const inFallbackInput = useContext(IosFallbackInputContext);
  const RNText = RN.Text;
  if (isStreamingBlock) {
    return <RNText {...props} selectable={false} />;
  }
  if (IOS_TEXT_VIEW) {
    const UITextView = getUITextView();
    return <UITextView uiTextView {...props} />;
  }
  if (
    Platform.OS === 'ios' &&
    iosFallbackTextInput &&
    !inFallbackInput &&
    props.selectable &&
    !props.onPress &&
    !props.onLongPress &&
    RN.TextInput
  ) {
    const RNTextInput = RN.TextInput;
    const {
      style,
      children,
      selectionColor,
      allowFontScaling,
      maxFontSizeMultiplier,
      accessibilityLabel,
      accessibilityRole,
      testID,
    } = props;
    return (
      <IosFallbackInputContext.Provider value={true}>
        <RNTextInput
          editable={false}
          multiline
          scrollEnabled={false}
          caretHidden
          contextMenuHidden={false}
          selectionColor={selectionColor}
          allowFontScaling={allowFontScaling}
          maxFontSizeMultiplier={maxFontSizeMultiplier}
          accessibilityLabel={accessibilityLabel}
          accessibilityRole={accessibilityRole}
          testID={testID}
          style={[style, READONLY_TEXT_INPUT_STYLE]}
        >
          {children}
        </RNTextInput>
      </IosFallbackInputContext.Provider>
    );
  }
  return <RNText {...props} />;
}

interface MergedCodeRun {
  color: string;
  text: string;
}

/**
 * Coalesces consecutive syntax tokens that share the exact same color (folding
 * line breaks into the preceding run, since newlines carry no visible color)
 * so highlighted code spawns a fraction of the child spans / ShadowNodes.
 */
function mergeCodeLines(lines: CodeLine[]): MergedCodeRun[] {
  const runs: MergedCodeRun[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    if (lineIndex > 0) {
      if (runs.length > 0) {
        runs[runs.length - 1].text += '\n';
      } else {
        runs.push({ color: '', text: '\n' });
      }
    }
    const line = lines[lineIndex];
    for (let tokenIndex = 0; tokenIndex < line.length; tokenIndex++) {
      const token = line[tokenIndex];
      if (!token.content) continue;
      const last = runs[runs.length - 1];
      if (last && last.color === token.color) {
        last.text += token.content;
      } else if (last && last.color === '' && last.text.endsWith('\n')) {
        last.color = token.color;
        last.text += token.content;
      } else {
        runs.push({ color: token.color, text: token.content });
      }
    }
  }
  return runs;
}

/**
 * Highlighted code as one selectable text: the code block, its full-screen
 * sheet and the tool code card. On iOS a long press selects a range and the
 * handles extend it across lines; React Native's iOS `Text` copies only the
 * whole block (KRTX-5816). The children stay flat: a `UITextView` takes its
 * text only from its direct strings and spans, never from a fragment's strings.
 */
export function CodeText({ lines, style }: { lines: CodeLine[]; style: StyleProp<TextStyle> }) {
  const runs = useMemo(() => mergeCodeLines(lines), [lines]);
  return (
    <MarkdownText selectable iosFallbackTextInput style={style}>
      {runs.map((run, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Runs have no IDs and carry no state; positions preserve repeated text and streaming updates.
        <MarkdownText key={index} style={run.color ? { color: run.color } : undefined}>
          {run.text}
        </MarkdownText>
      ))}
    </MarkdownText>
  );
}
