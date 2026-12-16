/**
 * KRTX-5818: on iOS a tool card's output selects a range of its text natively.
 * Each output renders through `react-native-uitextview`, whose native view
 * builds its text only from the `text` props of its `RNUITextViewChild` spans.
 * This test runs the library's real JS on the iOS path, with only the two
 * codegen native views as host stand-ins, and reads back that text: it must be
 * the whole output, line breaks included. React Native's iOS `Text selectable`
 * (the old render) offers only a whole-text Copy, and holds no span.
 * Run with `bun test --isolate`.
 */
import { afterEach, beforeAll, expect, test } from 'bun:test';
import { parseErrorContent } from '@/lib/session/activity';
import { mockGraph } from '@/lib/testing/mock-graph';
import { type ToolPart, toolCallBlock } from '@kortix/sdk';
import React from 'react';
import { type ReactTestInstance, type ReactTestRenderer, act, create } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) =>
  function NativeHost({ children, ...props }: HostProps) {
    return React.createElement(name, props, children);
  };
const none = () => null;
// The stand-ins the assertions find, by reference.
const NativeTextView = host('RNUITextView');
const NativeTextSpan = host('RNUITextViewChild');
const flatten = (style: unknown): object =>
  Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : typeof style === 'object' && style !== null
      ? style
      : {};
// Any palette key or spacing token: a stable value, so the styles stay real objects.
const tokens = <T,>(value: T) => new Proxy({}, { get: () => value });
const ToolDetailContext = React.createContext<string | false>(false);

await mockGraph(
  [
    'components/session/tool/tools/bash-tool.tsx',
    'components/session/tool/tools/pty-read-tool.tsx',
    'components/session/tool/tool-error.tsx',
    'components/session/tool/shared/infrastructure.tsx',
    'components/session/tool/shared/inline-diff-view.tsx',
  ],
  [
    // The text path under test stays real: the library's JS and its wrapper.
    'components/markdown/markdown-text',
    'react-native-uitextview',
    'components/session/tool/tools/bash-tool',
    'components/session/tool/tools/pty-read-tool',
    'components/session/tool/tool-error',
    'components/session/tool/shared/infrastructure',
    'components/session/tool/shared/inline-diff-view',
    // The parsers that decide what each card shows.
    '@kortix/sdk',
    'lib/session/tool-part-accessors',
    'lib/session/tools/files-bash',
    'lib/session/tools/files-pty',
    'lib/session/tool-output-parsers',
    '@kortix/shared',
    'lib/session/activity',
    'lib/session/unified-diff',
  ],
  {
    'react-native': {
      Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
      // The binary has the `RNUITextView` native view.
      UIManager: { hasViewManagerConfig: (name: string) => name === 'RNUITextView' },
      StyleSheet: { flatten, create: (s: unknown) => s, hairlineWidth: 1 },
      codegenNativeComponent: (name: string) =>
        name === 'RNUITextView' ? NativeTextView : NativeTextSpan,
      Text: host('rntext'),
      View: host('view'),
      Pressable: host('pressable'),
      ScrollView: host('scroll'),
    },
    nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
    '@/components/ui/text': { Text: host('text') },
    '@/lib/utils/fonts': { FONT_FAMILY: { regular: 'Roobert-Regular' } },
    '@/lib/session/user-message': { webSpace: (n: number) => n * 4 },
    '@/lib/session/disclosure-store': {
      disclosureKey: (kind: string, id: string) => `${kind}:${id}`,
      // Every fold is open: the stack trace and the earlier PTY lines render.
      useDisclosureState: () => ({ open: true, toggle: () => {} }),
    },
    '@/lib/code-theme': { normalizeLanguage: (language: string) => language },
    '@/lib/utils/tone': { useTone: () => 'light' },
    // Two coloured tokens per non-empty line, as Shiki splits a line.
    '@/lib/highlight/use-code-tokens': {
      useCodeTokens: (code: string) => ({
        highlighted: true,
        lines: code.split('\n').map((line) => {
          const half = Math.ceil(line.length / 2);
          return line
            ? [
                { content: line.slice(0, half), color: 'a' },
                { content: line.slice(half), color: 'b' },
              ]
            : [];
        }),
      }),
    },
    'components/session/tool/shared/styles': {
      TURN_TYPE: { xs: {}, xsRelaxed: {}, diff: { fontSize: 12.8 } },
      TURN_SPACE: tokens(4),
      FONT_MEDIUM: 'medium',
      monoFont: 'mono',
      useTurnPalette: () => tokens('#000'),
    },
    'components/session/tool/shared/surface': {
      ToolDetailContext,
      ToolScroll: host('tool-scroll'),
      ToolCopyButton: none,
      useToolCardFrame: () => ({}),
      useToolCardPad: () => 0,
      useToolIndent: () => 0,
      useToolRowVariant: () => ({ chain: false }),
    },
    'components/session/tool/shared/result-card': { ToolResultCard: host('result-card') },
    'components/session/tool/shared/code-card': {
      HighlightedCode: host('code'),
      ToolMarkdown: host('markdown'),
      ToolOutputCard: host('output-card'),
    },
    'components/session/tool/shared/output-block': { FoldedSection: host('folded') },
    'components/session/tool/shared/registry': { ToolRegistry: { register: () => {} } },
  },
);

/** Synthetic: punctuation, non-ASCII, an empty line, a long wrapped line. */
const LINES = [
  'Line one: "quoted", (parens) & symbols — €42.',
  'Grüße, naïve café, 日本語, ✓',
  '',
  `${'a long wrapped line that runs past the screen width '.repeat(6)}end.`,
  'last line',
];
const SOURCE = LINES.join('\n');

let BashTool: typeof import('./tools/bash-tool').BashTool;
let PtyReadTool: typeof import('./tools/pty-read-tool').PtyReadTool;
let ToolError: typeof import('./tool-error').ToolError;
let ToolOutputFallback: typeof import('./shared/infrastructure').ToolOutputFallback;
let RawOutputBlock: typeof import('./shared/infrastructure').RawOutputBlock;
let InlineDiffView: typeof import('./shared/inline-diff-view').InlineDiffView;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  ({ BashTool } = await import('./tools/bash-tool'));
  ({ PtyReadTool } = await import('./tools/pty-read-tool'));
  ({ ToolError } = await import('./tool-error'));
  ({ ToolOutputFallback, RawOutputBlock } = await import('./shared/infrastructure'));
  ({ InlineDiffView } = await import('./shared/inline-diff-view'));
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

/** The tool row's body alone, as the activity sheet's detail draws it. */
function render(element: React.ReactElement) {
  act(() => {
    tree = create(<ToolDetailContext.Provider value="body">{element}</ToolDetailContext.Provider>);
  });
  if (!tree) throw new Error('Expected the renderer to mount');
  return tree.root;
}

const completedCall = (tool: string, input: Record<string, unknown>, output: string): ToolPart => ({
  type: 'tool',
  id: `part-${tool}`,
  sessionID: 'session',
  messageID: 'message',
  callID: `call-${tool}`,
  tool,
  state: {
    status: 'completed',
    input,
    output,
    title: '',
    metadata: {},
    time: { start: 0, end: 1 },
  },
});

/**
 * Every natively selectable text under `root`: each `RNUITextView` and the text
 * the native view holds, the `text` props of its spans in order. A string that
 * is not a span's `text` is not part of what the user can select.
 */
function selectableTexts(root: ReactTestInstance) {
  return root
    .findAll((n) => n.type === NativeTextView)
    .map((view) => ({
      selectable: view.props.selectable,
      text: view
        .findAll((n) => n.type === NativeTextSpan)
        .map((span) => String(span.props.text))
        .join(''),
    }));
}

test('the plain shell output selects natively and holds the whole output', () => {
  const call = toolCallBlock(completedCall('bash', { command: 'cat notes.txt' }, SOURCE));
  expect(selectableTexts(render(<BashTool call={call} />))).toEqual([
    { selectable: true, text: SOURCE },
  ]);
});

test('the terminal output selects natively: the folded earlier lines and the visible tail', () => {
  // 30 lines: 6 fold away as "earlier", the last 24 stay visible.
  const buffer = Array.from({ length: 30 }, (_, i) => `${i + 1}: ${LINES[i % LINES.length]}`);
  const output = `<pty_output id="pty_1" status="running">\n${buffer.join('\n')}\n</pty_output>`;
  const call = toolCallBlock(completedCall('pty_read', { id: 'pty_1' }, output));
  expect(selectableTexts(render(<PtyReadTool call={call} />))).toEqual([
    { selectable: true, text: buffer.slice(0, 6).join('\n') },
    { selectable: true, text: buffer.slice(6).join('\n') },
  ]);
});

test('a tool error selects natively: the summary and the opened stack trace', () => {
  const error = [
    'Error: synthetic failure — Grüße "quoted"',
    'Traceback (most recent call last):',
    '  File "/tmp/example.py", line 3, in <module>',
    '    main()',
    'ValueError: bad value',
  ].join('\n');
  const { summary, traceback } = parseErrorContent(error);
  if (!traceback) throw new Error('Expected the error to carry a stack trace');
  expect(selectableTexts(render(<ToolError error={error} partId="part-error" />))).toEqual([
    { selectable: true, text: summary },
    { selectable: true, text: traceback },
  ]);
});

test('the `{success:false}` failure card selects its summary, detail and hint natively', () => {
  const error = `Request failed: ${JSON.stringify({ message: 'Nested detail: "quoted" — €42', status: 422 })}`;
  const output = JSON.stringify({
    success: false,
    error,
    hint: 'Try again with a smaller file.\nOr split it in two.',
  });
  expect(selectableTexts(render(<ToolOutputFallback output={output} />))).toEqual([
    { selectable: true, text: error },
    { selectable: true, text: 'Nested detail: "quoted" — €42' },
    { selectable: true, text: 'Try again with a smaller file.\nOr split it in two.' },
  ]);
});

test('the raw output block selects natively and holds the whole output', () => {
  expect(selectableTexts(render(<RawOutputBlock output={SOURCE} />))).toEqual([
    { selectable: true, text: SOURCE },
  ]);
});

test('each diff line selects natively and holds its whole line', () => {
  const before = ['keep one', 'old: "quoted" — €42', 'keep two'].join('\n');
  const after = ['keep one', 'new: Grüße, 日本語 ✓', 'keep two'].join('\n');
  expect(
    selectableTexts(
      render(<InlineDiffView oldValue={before} newValue={after} filename="notes.txt" />),
    ),
  ).toEqual([
    { selectable: true, text: 'keep one' },
    { selectable: true, text: 'old: "quoted" — €42' },
    { selectable: true, text: 'new: Grüße, 日本語 ✓' },
    { selectable: true, text: 'keep two' },
  ]);
});
