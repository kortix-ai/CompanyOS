/**
 * The user side of a turn: which prompt becomes which row, what the bubble,
 * the menu and the editor do with it, and the accent on its text selection.
 * The accent hook, the theme store and every parser are the real ones. Run
 * with `bun test --isolate`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { channelPromptText, peerMessagePromptText } from '@kortix/shared';
import { turnsOf } from '@/lib/testing/session-log';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);
const none = () => null;

let scheme: 'light' | 'dark' = 'light';
const copied: string[] = [];

mock.module('react-native', () => ({
  Appearance: { getColorScheme: () => scheme, addChangeListener: () => ({ remove() {} }) },
  Keyboard: { dismiss() {} },
  Pressable: host('pressable'),
  StyleSheet: { hairlineWidth: 1 },
  TextInput: host('text-input'),
  View: host('view'),
}));
mock.module('react-native-reanimated', () => ({
  default: { View: host('view') },
  Easing: { bezier: () => undefined },
  useAnimatedStyle: (style: () => unknown) => style(),
  useSharedValue: (value: number) => React.useRef({ value }).current,
  withTiming: (value: number) => value,
}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: scheme }), colorScheme: { set() {} } }));
mock.module('expo-router/react-navigation', () => ({ DefaultTheme: { colors: {} }, DarkTheme: { colors: {} } }));
mock.module('expo-linear-gradient', () => ({ LinearGradient: host('gradient') }));
mock.module('expo-clipboard', () => ({ setStringAsync: async (text: string) => void copied.push(text) }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('@kortix/sdk/react', () => ({ formatMegabytes: String }));
mock.module('@/lib/logger', () => ({ log: { log() {}, warn() {}, error() {} } }));
mock.module('@/lib/haptics', () => ({ haptics: { success() {}, medium() {}, selection() {} } }));
mock.module('@/lib/icons', () => ({
  AlarmIcon: none, ChatCircleIcon: none, CheckIcon: none, CopyIcon: none, DownloadSimpleIcon: none,
  EnvelopeIcon: none, LightningIcon: none, PencilIcon: none, PhoneIcon: none, TextTIcon: none,
}));
mock.module('@/lib/ui/reduce-motion', () => ({ useReduceMotion: () => true }));
mock.module('@/stores/pasted-text-store', () => ({ openPastedText() {} }));
mock.module('@/modules/kortix-context-menu', () => ({ NativeContextMenu: host('menu') }));
mock.module('@/components/icons/slack-icon', () => ({ SlackIcon: none }));
mock.module('@/components/icons/teams-icon', () => ({ TeamsIcon: none }));
mock.module('@/components/icons/discord-icon', () => ({ DiscordIcon: none }));
mock.module('@/components/icons/telegram-icon', () => ({ TelegramIcon: none }));
mock.module('@/components/kortix/KortixLogo', () => ({ KortixLogo: none }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: none }));
mock.module('@/components/kortix/sheet', () => ({ CopyContentButton: none, KortixBottomSheetModal: host('sheet') }));
mock.module('@/components/kortix/sheet-parts', () => ({ SheetScrollView: host('view') }));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ success() {} }) }));
mock.module('@/components/markdown/markdown-text', () => ({ MarkdownText: host('markdown') }));
mock.module('@/components/markdown/marked-text', () => ({ useReportActiveMatch: () => undefined }));
mock.module('@/components/markdown/markdown-theme', () => ({ markdownPalette: () => ({ findMatch: 'yellow' }) }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/ui/context-menu', () => ({
  ContextMenu: none, ContextMenuContent: none, ContextMenuItem: none,
  ContextMenuLabel: none, ContextMenuSeparator: none, ContextMenuTrigger: none,
}));
mock.module('@/components/session/SessionFileScope', () => ({
  useOpenSessionFile: () => () => {},
  useOpenSessionMedia: () => () => {},
  useSessionFileSource: () => null,
}));
mock.module('../ParticipantAvatar', () => ({ ParticipantAvatar: none }));
mock.module('../mention-chip', () => ({ MentionChip: host('chip') }));
mock.module('../attachment-tile', () => ({
  AttachmentOverflowTile: none,
  AttachmentRemoveButton: host('remove'),
  AttachmentTile: host('tile'),
}));
mock.module('./use-sandbox-image', () => ({ useSandboxImage: () => ({ phase: 'idle' }) }));
mock.module('./agent-notice', () => ({ AgentNotice: host('agent-notice') }));
mock.module('./approval-notice', () => ({ ApprovalNotice: host('approval-notice') }));
mock.module('./peer-message', () => ({ PeerMessage: host('peer-message') }));
mock.module('./source-pill', () => ({ SourcePill: host('source-pill') }));

let UserMessage: typeof import('./user-message').UserMessage;
let UserMessageBubble: typeof import('./user-message').UserMessageBubble;
let useFindInChat: typeof import('@/lib/session/find-in-chat').useFindInChat;
let useThemeStore: typeof import('@/stores/theme-store').useThemeStore;
let resolveAccentTint: typeof import('@/lib/ui/accent-tint').resolveAccentTint;
let THEME: typeof import('@/lib/utils/theme').THEME;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ UserMessage, UserMessageBubble } = await import('./user-message'));
  ({ useFindInChat } = await import('@/lib/session/find-in-chat'));
  ({ useThemeStore } = await import('@/stores/theme-store'));
  ({ resolveAccentTint } = await import('@/lib/ui/accent-tint'));
  ({ THEME } = await import('@/lib/utils/theme'));
});

let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  scheme = 'light';
  useThemeStore.setState({ tint: 'default' });
  useFindInChat.getState().close();
  copied.length = 0;
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

type Block = string | { synthetic: string };
type Props = React.ComponentProps<typeof UserMessage>;

/** A sent message, through the adapter the app reads its session log with. */
function turnOf(...blocks: Block[]) {
  const parts = blocks.map((block, i) => ({
    id: `prt_${i}`,
    type: 'text',
    ...(typeof block === 'string' ? { text: block } : { text: block.synthetic, synthetic: true }),
  }));
  return turnsOf([{ info: { id: 'msg_1', role: 'user', sessionID: 'ses_test', time: { created: 1 } }, parts }])[0];
}

function show(element: React.ReactElement): ReactTestInstance {
  act(() => {
    if (tree) tree.update(element);
    else tree = create(element);
  });
  if (!tree) throw new Error('nothing rendered');
  return tree.root;
}
const render = (blocks: Block[], props: Partial<Props> = {}) =>
  show(<UserMessage turn={turnOf(...blocks)} isDark={scheme === 'dark'} {...props} />);

const all = (root: ReactTestInstance, type: string) => root.findAll((node) => String(node.type) === type);
const one = (root: ReactTestInstance, type: string) => {
  const found = all(root, type);
  expect(found.map((node) => String(node.type))).toEqual([type]);
  return found[0];
};
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const actionsOf = (root: ReactTestInstance) =>
  (one(root, 'menu').props.actions as { id: string }[]).map((action) => action.id);
const pick = async (root: ReactTestInstance, id: string) =>
  act(async () => one(root, 'menu').props.onPressAction({ nativeEvent: { id } }));
const pillOf = (root: ReactTestInstance) => {
  const { source, sender, title, subtitle, rows } = one(root, 'source-pill').props;
  return { source, sender, title, subtitle, rows };
};

const SESSION = '0b7c2f1e-0000-4000-8000-000000000001';
const AGENT_NOTICE = [
  'A background subagent you started has finished. This message is from the platform, not from the user.',
  `task_id: ${SESSION}`,
  'status: completed',
  '',
  '<kortix_system type="session-report" source="subagent">',
  '<session-report>',
  `<session-id>${SESSION}</session-id>`,
  '<status>COMPLETE</status>',
  '<project>writer</project>',
  '<prompt>Draft the post (@writer subagent)</prompt>',
  '<result>\n<task_result>\nThe draft is ready.\n</task_result>\n</result>',
  '</session-report>',
  '</kortix_system>',
  '',
  `Continue your task with this result. To send this subagent a follow-up, call \`agent\` with task_id ${SESSION}.`,
].join('\n');
const PEER = peerMessagePromptText({
  kind: 'message', from: 'reviewer', fromShortId: '3f2a1b9c', messageId: 'm_1', summary: null, text: 'Section 2 is written.',
});
const APPROVAL = 'Your request to run gmail.create_filter was denied — continue without it.';
const REMINDER = '[REMINDER reminder.0123456789ab — one-time scheduled check-in on this session, not a new user message.]\n\nDid it arrive?';
const TRIGGER = '<trigger_event>\n{"trigger":"daily-report","data":{"manual":true}}\n</trigger_event>\n\nSummarize the day.';
const COMMAND = '<skill name="review" location="/skills/review/SKILL.md">\nReview the change.\n</skill>\n\n<reply_context>quoted line</reply_context>\ncheck @notes.md';
const fileTag = (path: string) => `<file path="${path}" mime="text/csv" filename="${path.split('/').pop()}"></file>`;
const slack = (text: string, notes: string[] = []) =>
  channelPromptText({ platform: 'Slack', sender: 'Sam Rivera', where: '#launch', text, reply: 'slack send', notes });

describe('accent', () => {
  const LOOKS = [['default', 'light'], ['purple', 'light'], ['default', 'dark'], ['purple', 'dark']] as const;
  type Look = (typeof LOOKS)[number];
  const selectionOf = ([tint, theme]: Look) => resolveAccentTint(tint, theme === 'dark').selection;
  function apply([tint, theme]: Look) {
    scheme = theme;
    act(() => useThemeStore.setState({ tint }));
  }

  test('the looks below have a selection color each: the tint and the theme both count', () => {
    expect(new Set(LOOKS.map(selectionOf)).size).toBe(3); // The default tint selects in one blue on both themes.
  });

  test('a mounted bubble selects text in the tint of the current theme, on a neutral surface', () => {
    for (const look of LOOKS) {
      apply(look);
      const dark = look[1] === 'dark';
      const root = show(<UserMessageBubble isDark={dark} quotes={['quoted line']}>reply</UserMessageBubble>);
      expect(one(root, 'markdown').props.selectionColor).toBe(selectionOf(look));
      expect(one(root, 'pressable').props.style.backgroundColor).toBe(dark ? THEME.dark.card : THEME.light.secondary);
    }
  });

  test('a channel message keeps the theme ink on every tint, and its selectable text takes the accent', async () => {
    for (const look of LOOKS) {
      apply(look);
      const root = render([slack('Hi @Kortix, ship it')]);
      const ink = { color: THEME[look[1]].foreground };
      expect(one(root, 'chip').props).toMatchObject({ kind: 'agent', label: 'Kortix' });
      expect(all(one(root, 'menu'), 'text')[0].props.style[1]).toEqual(ink);
      await pick(root, 'select');
      const selectable = one(root, 'markdown');
      expect(textOf(selectable)).toBe('Hi @Kortix, ship it');
      expect(selectable.props.style[1]).toEqual(ink);
      expect(selectable.props.selectionColor).toBe(selectionOf(look));
      act(() => one(root, 'button').props.onPress());
    }
  });

  test('the editor selects text in the accent too', () => {
    for (const look of LOOKS) {
      apply(look);
      const root = render(['draft'], { editingText: 'draft', onEditSend() {}, onEditCancel() {} });
      expect(one(root, 'text-input').props.selectionColor).toBe(selectionOf(look));
    }
  });
});

describe('prompts nobody typed here', () => {
  test('an agent notice reads from a synthetic block, and opens its session', () => {
    const onSessionMention = () => {};
    const row = one(render([{ synthetic: AGENT_NOTICE }], { onSessionMention }), 'agent-notice');
    expect(row.props.prompt).toMatchObject({ kind: 'single', notice: { sessionId: SESSION, status: 'completed' } });
    expect(row.props.onOpenSession).toBe(onSessionMention);
  });

  test('a peer message reads from a synthetic block', () => {
    const row = one(render([{ synthetic: PEER }]), 'peer-message');
    expect(row.props.info).toMatchObject({ kind: 'message', from: 'reviewer', text: 'Section 2 is written.' });
  });

  test('an agent notice wins over a peer message in an earlier block, and a peer message over an approval', () => {
    const both = render([{ synthetic: PEER }, { synthetic: AGENT_NOTICE }]);
    expect([all(both, 'agent-notice').length, all(both, 'peer-message').length]).toEqual([1, 0]);
    const peer = render([APPROVAL, { synthetic: PEER }]);
    expect([all(peer, 'peer-message').length, all(peer, 'approval-notice').length]).toEqual([1, 0]);
  });

  test('a decided approval is its notice', () => {
    expect(one(render([APPROVAL]), 'approval-notice').props.notice).toMatchObject({ state: 'denied', action: 'gmail.create_filter' });
  });

  test('a reminder and a trigger carry their pill over the prompt, and cannot be edited', () => {
    const reminder = render([REMINDER], { onEditStart() {} });
    expect(pillOf(reminder)).toEqual({
      source: 'Trigger', sender: 'One-time', title: 'Trigger', subtitle: 'One-time',
      rows: [{ label: 'ID', value: 'reminder.0123456789ab' }],
    });
    expect(textOf(one(reminder, 'menu'))).toBe('Did it arrive?');
    expect(actionsOf(reminder)).toEqual(['copy', 'select']);

    const trigger = render([TRIGGER], { onEditStart() {} });
    expect(pillOf(trigger)).toEqual({
      source: 'Trigger', sender: 'daily-report', title: 'daily-report', subtitle: 'Trigger',
      rows: [{ label: 'Run', value: 'Manual' }],
    });
    expect(textOf(one(trigger, 'menu'))).toBe('Summarize the day.');
    expect(actionsOf(trigger)).toEqual(['copy', 'select']);
  });

  test('Slack, Teams and Telegram prompts are cards, in the current and the pre-2026 shape', () => {
    for (const [platform, source] of [['Slack', 'Slack'], ['Teams', 'Microsoft Teams'], ['Telegram', 'Telegram']] as const) {
      const prompts = [
        channelPromptText({ platform, sender: 'Alex Kim', where: 'Launch', text: 'And production?', reply: 'send', notes: [] }),
        `[${platform} · Launch · message from Alex Kim]\nAnd production?`,
      ];
      for (const prompt of prompts) {
        const root = render([prompt]);
        expect(pillOf(root)).toMatchObject({ source, sender: 'Alex Kim' });
        expect(textOf(one(root, 'menu'))).toBe('And production?');
      }
    }
  });

  test('a channel message draws the files Kortix wrote after it; a tag its sender typed stays text', () => {
    const typed = `See ${fileTag('/typed/fake.csv')}`;
    const root = render([slack(typed, [fileTag('/uploads/q3.csv')])], { onEditStart() {} });
    expect(pillOf(root)).toEqual({
      source: 'Slack', sender: 'Sam Rivera', title: 'Sam Rivera', subtitle: 'Slack · #launch',
      rows: [{ label: 'Channel', value: '#launch' }, { label: 'From', value: 'Sam Rivera' }],
    });
    expect(all(root, 'tile').map((tile) => tile.props.filename)).toEqual(['q3.csv']);
    expect(textOf(one(root, 'menu'))).toBe(typed);
    expect(actionsOf(root)).toEqual(['copy', 'select']);
  });

  test('a channel file sent with no caption has no bubble, and its label shows when no file came', () => {
    const file = render([slack('(file q3.csv)', [fileTag('/uploads/q3.csv')])]);
    expect([all(file, 'tile').length, all(file, 'menu').length]).toEqual([1, 0]);
    expect(textOf(one(render([slack('(file q3.csv)')]), 'menu'))).toBe('(file q3.csv)');
  });
});

describe('typed prompts', () => {
  test('a command draws its quote once, and Copy and Edit get the command without the quote markup', async () => {
    const edits: unknown[] = [];
    const root = render([COMMAND], { onEditStart: (...args) => void edits.push(args) });
    expect(all(root, 'chip').map((chip) => [chip.props.kind, chip.props.label])).toEqual([
      ['command', 'review'],
      ['file', 'notes.md'],
    ]);
    expect(textOf(one(root, 'markdown'))).toBe('quoted line');
    expect(textOf(one(root, 'menu'))).toBe('quoted line check ');
    await pick(root, 'copy');
    await pick(root, 'edit');
    expect(copied).toEqual(['/review check @notes.md']);
    expect(edits).toEqual([['msg_1', '/review check @notes.md']]);
  });

  test('a template command is found again when the command list arrives', () => {
    const prompt = 'Summarize this repository for a new teammate: the API';
    const commands: Props['commands'] = [
      { name: 'tour', template: 'Summarize this repository for a new teammate: $ARGUMENTS', hints: [] },
    ];
    const turn = turnOf(prompt);
    expect(textOf(one(show(<UserMessage turn={turn} isDark={false} />), 'menu'))).toBe(prompt);
    const root = show(<UserMessage turn={turn} isDark={false} commands={commands} />);
    expect(one(root, 'chip').props).toMatchObject({ kind: 'command', label: 'tour' });
    expect(textOf(one(root, 'menu'))).toBe(' the API');
  });

  test('Select text swaps the bubble to selectable text without the menu, until Done', async () => {
    const root = render(['Ship the report'], { onEditStart() {} });
    expect(actionsOf(root)).toEqual(['copy', 'select', 'edit']);
    await pick(root, 'select');
    expect(textOf(one(root, 'markdown'))).toBe('Ship the report');
    expect(one(root, 'markdown').props.selectable).toBe(true);
    expect(one(root, 'menu').props.enabled).toBe(false);
    act(() => one(root, 'button').props.onPress());
    expect(all(root, 'markdown')).toHaveLength(0);
    expect(one(root, 'menu').props.enabled).toBe(true);
  });

  test('Find in chat lights its matches in a typed and in a channel bubble', () => {
    act(() => useFindInChat.setState({ sessionId: 'ses_test', query: 'ship' }));
    for (const prompt of ['Ship the report', slack('Hi, ship it')]) {
      const lit = all(render([prompt]), 'text').filter((node) => node.props.style?.[1]?.backgroundColor === 'yellow');
      expect(lit.map(textOf).join().toLowerCase()).toBe('ship');
    }
  });

  test('a long message, typed or from a channel, clamps and opens whole in a sheet', () => {
    const long = 'A long synthetic line. '.repeat(40).trim();
    for (const prompt of [long, slack(long)]) {
      const root = render([prompt]);
      expect(all(root, 'sheet')).toHaveLength(0);
      const measured = root.find((node) => String(node.type) === 'view' && 'onLayout' in node.props);
      act(() => measured.props.onLayout({ nativeEvent: { layout: { height: 900 } } }));
      expect(one(root, 'pressable').props.accessibilityLabel).toBe('Show the whole message');
      expect(textOf(one(root, 'sheet'))).toBe(long);
      act(() => tree?.unmount());
      tree = undefined;
    }
  });

  test('a failed send dims its bubble, and a sender squares the corner under their avatar', () => {
    const looks = (props: Partial<Props>) => {
      const root = render(['Ship the report'], props);
      const [wrapper] = all(one(root, 'menu'), 'view');
      const corner = one(root, 'pressable').props.style.borderTopRightRadius;
      return [wrapper.props.style, corner, all(root, 'button').map(textOf)];
    };
    const sender: Props['sender'] = { name: 'Ada Example', email: null };
    expect(looks({})).toEqual([undefined, undefined, []]);
    expect(looks({ sender, uploadStatus: { state: 'failed', onRetry() {} } })).toEqual([{ opacity: 0.5 }, 4, ['Not sent · Try again']]);
  });

  test('editing replaces the column, notices included, and Send returns the text with the kept files', () => {
    const sent: unknown[] = [];
    const editing: Partial<Props> = {
      editingText: 'Ship it',
      onEditCancel() {},
      onEditSend: (id, text, kept) => void sent.push([id, text, kept.map((file) => file.filename)]),
    };
    const prompt = `Ship it\n\n${fileTag('/uploads/a.csv')}\n${fileTag('/uploads/b.csv')}`;
    const root = render([prompt], editing);
    expect(all(root, 'menu')).toHaveLength(0);
    expect(all(root, 'tile').map((tile) => tile.props.filename)).toEqual(['a.csv', 'b.csv']);
    act(() => all(root, 'remove')[0].props.onRemove());
    act(() => one(root, 'text-input').props.onChangeText('Ship it today'));
    act(() => all(root, 'button')[1].props.onPress());
    expect(sent).toEqual([['msg_1', 'Ship it today', ['b.csv']]]);

    const notice = render([{ synthetic: AGENT_NOTICE }], editing);
    expect([all(notice, 'text-input').length, all(notice, 'agent-notice').length]).toEqual([1, 0]);
  });
});
