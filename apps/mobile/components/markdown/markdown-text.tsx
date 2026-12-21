/**
 * The markdown text node and the external-link opener, shared by every
 * markdown renderer module (KRTX-1292: moved out of `selectable-markdown.tsx`
 * so the table and selection-fallback renderers import them without a cycle
 * through the main module).
 */
import { useContext, useMemo } from 'react';
// Namespace import for `Text` / `UIManager`: component tests that mock
// `react-native` with only the names their own graph uses still load this
// module safely. `Platform` is imported directly for Metro platform shaking.
import * as RN from 'react-native';
import { Platform, type StyleProp, type TextProps, type TextStyle } from 'react-native';
import type { CodeLine } from '@/lib/highlight/shiki';
import { StreamingBlockContext } from '@/components/markdown/markdown-streaming-context';

/**
 * The running iOS binary has `react-native-uitextview`'s native view. An OTA
 * update can reach a binary built before it: that binary renders plain `Text`
 * and keeps the double-tap selection sheet.
 */
export const IOS_TEXT_VIEW =
  Platform.OS === 'ios' && Boolean(RN.UIManager?.hasViewManagerConfig?.('RNUITextView'));

let cachedUITextView: typeof import('react-native-uitextview').UITextView | null = null;
function getUITextView() {
  if (!cachedUITextView) {
    cachedUITextView = (
      require('react-native-uitextview') as typeof import('react-native-uitextview')
    ).UITextView;
  }
  return cachedUITextView;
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
export function MarkdownText(props: TextProps) {
  const isStreamingBlock = useContext(StreamingBlockContext);
  const RNText = RN.Text;
  if (isStreamingBlock) {
    return <RNText {...props} selectable={false} />;
  }
  if (IOS_TEXT_VIEW) {
    const UITextView = getUITextView();
    return <UITextView uiTextView {...props} />;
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
    <MarkdownText selectable style={style}>
      {runs.map((run, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Runs have no IDs and carry no state; positions preserve repeated text and streaming updates.
        <MarkdownText key={index} style={run.color ? { color: run.color } : undefined}>
          {run.text}
        </MarkdownText>
      ))}
    </MarkdownText>
  );
}
