import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { type ReactTestInstance, type ReactTestRenderer, act, create } from 'react-test-renderer';

import { mockGraph } from '@/lib/testing/mock-graph';

/**
 * The Files page and its sheets as one surface: a file opens at its preview,
 * walks to its history and to one checkpoint and back, the version chooser
 * picks the ref every read uses, and View options sorts, switches the layout
 * and downloads. Real: the page, its sheets, the list and version helpers.
 * Every other import is a stub.
 */

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);

const COMMIT = {
  hash: 'abc1234def',
  short_hash: 'abc1234',
  subject: 'Tighten the intro',
  author_name: 'Ada Example',
  authored_at: '2026-01-01T00:00:00Z',
  committed_at: '2026-01-02T00:00:00Z',
};
const VERSIONS = [
  { name: 'main', committed_at: '2026-01-02T00:00:00Z' },
  { name: 'draft', committed_at: '2026-01-01T00:00:00Z' },
];
const ENTRIES = [
  { path: 'docs', type: 'directory' },
  { path: 'alpha.md', type: 'file', size: 10 },
  { path: 'beta.ts', type: 'file', size: 2048 },
];
const query = (data: unknown) => ({
  data,
  isPending: data === undefined,
  isLoading: data === undefined,
  isFetching: false,
  isError: false,
  refetch: async () => {},
});

/** What each read was asked for, newest last. */
const reads = { content: [] as unknown[][], history: [] as unknown[][], diff: [] as unknown[][] };
/** The text each file's read answers; a missing path is still loading. */
let texts: Record<string, string>;
let history: Record<string, unknown>;
let diff: Record<string, unknown>;
let partial: boolean;
const downloads: unknown[][] = [];
/** The sheets opened and closed, by title. */
const sheetCalls: string[] = [];

type RowsProps = {
  data: unknown[];
  renderItem: (info: { item: unknown; index: number }) => React.ReactNode;
  keyExtractor: (item: unknown) => string;
  ListHeaderComponent?: React.ReactNode;
  ListEmptyComponent?: React.ReactNode;
};
const rowsHost =
  (name: string) =>
  ({ data, renderItem, keyExtractor, ListHeaderComponent, ListEmptyComponent }: RowsProps) =>
    React.createElement(
      name,
      null,
      ListHeaderComponent,
      data.map((item, index) => <React.Fragment key={keyExtractor(item)}>{renderItem({ item, index })}</React.Fragment>),
      data.length === 0 ? ListEmptyComponent : null,
    );

type SheetProps = React.PropsWithChildren<{
  ref?: React.Ref<unknown>;
  title?: string;
  titleLeading?: React.ReactNode;
  titleTrailing?: React.ReactNode;
  onDismiss?: () => void;
  onBackPress?: () => boolean;
}>;
function Sheet({ ref, children, titleLeading, titleTrailing, ...props }: SheetProps) {
  React.useImperativeHandle(ref, () => ({
    present: () => sheetCalls.push('present'),
    dismiss: () => {
      sheetCalls.push(`dismiss ${props.title}`);
      props.onDismiss?.();
    },
  }));
  return React.createElement('sheet', props, titleLeading, titleTrailing, children);
}

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': {
    View: host('view'),
    Pressable: host('pressable'),
    ScrollView: host('scroll'),
    Platform: { OS: 'android' },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  },
  'react-native-reanimated': { default: { View: host('animated'), FlatList: rowsHost('list') } },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
  '@/components/files/FilePreviewRenderers': { FilePreview: host('preview') },
  '@/components/files/file-preview-webview': { FilePreviewBottomInsetContext: React.createContext(0) },
  '@/components/diff/PatchDiffView': { PatchDiffView: host('diff') },
  '@/components/kortix/collapsible-large-header': {
    CollapsibleLargeHeader: ({ rightActions }: { rightActions: React.ReactNode }) => rightActions,
    useCollapsibleHeaderScroll: () => ({ scrollY: { value: 0 }, onScroll() {}, headerInset: 0 }),
  },
  '@/components/kortix/liquid-glass': { GlassButtons: host('glass'), useLiquidGlassAvailable: () => false },
  '@/components/kortix/native-menu-button': { NATIVE_MENU_AVAILABLE: false, NativeMenuButton: host('menu') },
  '@/components/kortix/pinned-bar': { PinnedBar: host('bar'), usePinnedBarInset: () => 56 },
  '@/components/kortix/settings-list': {
    SettingsGroup: host('group'),
    SettingsGroupItem: host('item'),
    SettingsRow: host('row'),
  },
  '@/components/kortix/sheet': {
    KortixBottomSheetModal: Sheet,
    CopyContentButton: host('copy'),
    useContentSheetBottomInset: () => 0,
  },
  '@/components/kortix/sheet-parts': { SheetFlatList: rowsHost('rows'), SheetScrollView: host('scroll') },
  '@/components/kortix/sheet-push': { POP_IN: 'pop-in', PUSH_IN: 'push-in', SheetBackButton: host('back') },
  '@/components/kortix/toast-provider': { useToast: () => ({ success() {}, error() {} }) },
  '@/components/ui/button': { Button: host('button') },
  '@/components/ui/text': { Text: host('text') },
  '@/lib/haptics': { haptics: { tap() {}, success() {}, warning() {}, selection() {} } },
  '@/lib/files/folder-tone': { folderTone: () => 'blue' },
  '@/lib/utils/tone': { useTone: () => 'light' },
  '@/lib/utils/theme': {
    THEME: { light: { background: 'b' }, dark: { background: 'b' }, accent: { light: { blue: 'blue' } } },
  },
  '@/lib/projects/triggers-format': { relativeTime: (at: string) => `at ${at.slice(0, 10)}` },
  '@/lib/projects/hooks': {
    useProjectBranches: () => query({ default_branch: 'main', branches: VERSIONS }),
    useProjectDirectory: () => ({ ...query({ pages: [{ entries: ENTRIES }] }), hasNextPage: partial }),
    useProjectFileSearch: () => query(undefined),
    useProjectFileContent: (...args: unknown[]) => {
      reads.content.push(args);
      const text = texts[args[1] as string];
      return query(text === undefined ? undefined : { content: text });
    },
    useProjectFileHistory: (...args: unknown[]) => {
      reads.history.push(args);
      return history;
    },
    useProjectCommitDiff: (...args: unknown[]) => {
      reads.diff.push(args);
      return diff;
    },
  },
  '@/lib/projects/projects-client': {
    projectArchiveRequest: async (...args: unknown[]) => args,
  },
  '@/lib/files/save-to-device': {
    downloadToDevice: async (...args: unknown[]) => {
      downloads.push(args);
      return { status: 'saved', folder: 'Downloads' };
    },
  },
};

let FilesNavPage: typeof import('./FilesNavPage').FilesNavPage;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await mockGraph(
    ['@/components/pages/FilesNavPage'],
    [
      '@/components/pages/FileSheet',
      '@/components/pages/FileTile',
      '@/components/pages/FileVersionSheet',
      '@/components/pages/FileViewOptions',
      '@/lib/files/file-name',
      '@/lib/files/files-list-items',
      '@/lib/files/tree-search',
      '@/lib/projects/version-label',
    ],
    fakes,
  );
  ({ FilesNavPage } = await import('./FilesNavPage'));
});

let tree: ReactTestRenderer;
const open = () =>
  act(async () => {
    tree = create(<FilesNavPage page={{ id: 'files', label: 'Files' }} projectId="w1" />);
  });
beforeEach(() => {
  texts = { 'alpha.md': '# Alpha' };
  history = query({ commits: [COMMIT] });
  diff = query({ patch: '@@ patch @@' });
  partial = false;
});
afterEach(async () => {
  await act(async () => tree.unmount());
  for (const list of [reads.content, reads.history, reads.diff, downloads, sheetCalls]) list.length = 0;
});

const all = (type: string, within: ReactTestInstance = tree.root) => within.findAll((node) => node.type === type);
const words = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === 'string' ? child : words(child))).join('');
const press = (node: ReactTestInstance) => act(async () => (node.props.onPress as () => void)());
const button = (label: string) => {
  const found = all('button').find((node) => words(node) === label || node.props.accessibilityLabel === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
};
const row = (label: string, within?: ReactTestInstance) => {
  const found = all('row', within).find((node) => node.props.label === label);
  if (!found) throw new Error(`no ${label} row`);
  return found;
};
const tiles = () => all('pressable').map((node) => node.props.accessibilityLabel as string);
const openTile = (label: string) => press(all('pressable').find((node) => node.props.accessibilityLabel === label)!);
const sheet = (title: string | undefined) => all('sheet').find((node) => node.props.title === title)!;
/** The file sheet is the third sheet of the page: View options, Version, file. */
const fileSheet = () => all('sheet')[2];
const entering = () => all('animated', fileSheet())[0].props.entering;
const back = () => press(all('back', fileSheet())[0]);

describe('file sheet', () => {
  test('a file opens at its preview, read at the default version, with its text to copy and no history read', async () => {
    await open();
    await openTile('alpha.md, 10 B');

    expect(sheetCalls).toEqual(['present']);
    expect(fileSheet().props.title).toBe('alpha.md');
    expect(entering()).toBeUndefined();
    expect(all('back', fileSheet())).toHaveLength(0);
    expect(all('preview')[0].props).toMatchObject({ content: '# Alpha', fileName: 'alpha.md', filePath: 'alpha.md' });
    expect(all('copy')[0].props.text).toBe('# Alpha');
    expect(reads.content.at(-1)).toEqual(['w1', 'alpha.md', 'main']);
    expect(reads.history.every(([, path]) => path === null)).toBe(true);
  });

  test('preview → history → checkpoint, and back the same way, on the same file and version', async () => {
    await open();
    await openTile('alpha.md, 10 B');

    await press(button('History'));
    expect(fileSheet().props.title).toBe('History');
    expect(entering()).toBe('push-in');
    expect(all('copy')).toHaveLength(0);
    expect(reads.history.at(-1)).toEqual(['w1', 'alpha.md', 'main']);
    expect(row(COMMIT.subject).props.accessibilityLabel).toBe('Tighten the intro, at 2026-01-02');

    await press(row(COMMIT.subject));
    expect(fileSheet().props.title).toBe('abc1234');
    expect(entering()).toBe('push-in');
    expect(words(all('animated', fileSheet())[0])).toBe('Tighten the introAda Example · at 2026-01-02');
    expect(reads.diff.at(-1)).toEqual(['w1', 'abc1234def', 'alpha.md']);
    expect(all('diff')[0].props).toMatchObject({ patch: '@@ patch @@', isDark: false });

    await back();
    expect(fileSheet().props.title).toBe('History');
    expect(entering()).toBe('pop-in');

    await back();
    expect(fileSheet().props.title).toBe('alpha.md');
    expect(entering()).toBe('pop-in');
    expect(all('back', fileSheet())).toHaveLength(0);
    expect(all('copy')[0].props.text).toBe('# Alpha');
    expect(reads.content.every((args) => args.join() === 'w1,alpha.md,main')).toBe(true);
  });

  test('the system back walks the same way, then leaves the sheet to close', async () => {
    await open();
    await openTile('alpha.md, 10 B');
    await press(button('History'));
    await press(row(COMMIT.subject));

    const systemBack = async () => {
      let handled: boolean | undefined;
      await act(async () => {
        handled = (fileSheet().props.onBackPress as () => boolean)();
      });
      return [handled, fileSheet().props.title];
    };
    expect(await systemBack()).toEqual([true, 'History']);
    expect(await systemBack()).toEqual([true, 'alpha.md']);
    expect(await systemBack()).toEqual([false, 'alpha.md']);
  });

  test('a close resets the view and the copy text: the next file opens at its preview with nothing to copy', async () => {
    await open();
    await openTile('alpha.md, 10 B');
    await press(button('History'));
    await act(async () => (fileSheet().props.onDismiss as () => void)());
    expect(fileSheet().props.title).toBeUndefined();
    expect(all('animated', fileSheet())).toHaveLength(0);
    expect(all('copy')).toHaveLength(0);

    // `beta.ts` has not loaded: the copy button must not hold `alpha.md`'s text.
    await openTile('beta.ts, 2.0 KB');
    expect(fileSheet().props.title).toBe('beta.ts');
    expect(entering()).toBeUndefined();
    expect(all('copy')).toHaveLength(0);

    texts['beta.ts'] = 'export {}';
    await act(async () => tree.update(<FilesNavPage page={{ id: 'files', label: 'Files' }} projectId="w1" />));
    expect(all('copy')[0].props.text).toBe('export {}');
  });

  test('history and checkpoint say when they are empty or failed', async () => {
    history = query({ commits: [] });
    await open();
    await openTile('alpha.md, 10 B');
    await press(button('History'));
    expect(words(fileSheet())).toBe('No checkpoints for this file yet');
    await act(async () => tree.unmount());

    history = { ...query(undefined), isPending: false, isError: true };
    await open();
    await openTile('alpha.md, 10 B');
    await press(button('History'));
    expect(words(fileSheet())).toBe('Unable to load the history');
    await act(async () => tree.unmount());

    history = query({ commits: [{ ...COMMIT, subject: '', author_name: '' }] });
    diff = { ...query(undefined), isLoading: false, isError: true };
    await open();
    await openTile('alpha.md, 10 B');
    await press(button('History'));
    await press(row('(no message)'));
    expect(words(fileSheet())).toBe("(no message)Unknown · at 2026-01-02Unable to load this checkpoint's changes");
  });
});

describe('version chooser', () => {
  test('a chosen version goes back to the top folder, closes the sheet and is the ref the file reads use', async () => {
    await open();
    await openTile('docs, folder');
    expect(tiles()).toContain('docs');

    expect(all('row', sheet('Version')).map((node) => [node.props.label, node.props.value, node.props.checked])).toEqual([
      ['main', 'Default', true],
      ['draft', 'at 2026-01-01', false],
    ]);
    await press(row('draft', sheet('Version')));
    expect(sheetCalls).toEqual(['dismiss Version']);
    expect(row('draft', sheet('Version')).props.checked).toBe(true);
    expect(tiles()).not.toContain('docs');

    await openTile('alpha.md, 10 B');
    await press(button('History'));
    expect(reads.content.at(-1)).toEqual(['w1', 'alpha.md', 'draft']);
    expect(reads.history.at(-1)).toEqual(['w1', 'alpha.md', 'draft']);
  });
});

describe('view options', () => {
  const options = () => sheet('View options');

  test('sort and layout apply at once and keep the sheet open; download closes it first', async () => {
    await open();
    await press(button('View options'));
    expect(sheetCalls).toEqual(['present']);
    expect(all('row', options()).map((node) => [node.props.label, node.props.checked])).toEqual([
      ['Name, A to Z', true],
      ['Name, Z to A', false],
      ['Type, A to Z', false],
      ['Type, Z to A', false],
      ['Grid', true],
      ['List', false],
      ['Download all files', undefined],
    ]);

    expect(tiles()).toEqual(['docs, folder', 'alpha.md, 10 B', 'beta.ts, 2.0 KB']);
    await press(row('Name, Z to A', options()));
    expect(tiles()).toEqual(['docs, folder', 'beta.ts, 2.0 KB', 'alpha.md, 10 B']);
    await press(row('List', options()));
    expect(tiles()).toEqual([]);
    expect(all('row', all('list')[0]).map((node) => [node.props.label, node.props.value])).toEqual([
      ['docs', undefined],
      ['beta.ts', '2.0 KB'],
      ['alpha.md', '10 B'],
    ]);
    expect(sheetCalls).toEqual(['present']);

    await press(row('Download all files', options()));
    expect(sheetCalls).toEqual(['present', 'dismiss View options']);
    expect(downloads).toEqual([[['w1', 'main', undefined], 'workspace.zip']]);

    await press(row('docs', all('list')[0]));
    await press(row('Download this folder', options()));
    expect(downloads.at(-1)).toEqual([['w1', 'main', 'docs'], 'docs.zip']);
  });

  test('a partial folder turns sorting off and says why', async () => {
    partial = true;
    await open();
    expect(all('row', options()).map((node) => node.props.disabled)).toEqual([true, true, true, true, undefined, undefined, false]);
    expect(words(options())).toBe('Sorting applies once every item is loaded.');
  });

  test('where the system menu exists, it holds the same choices in place of the button', async () => {
    mock.module('@/components/kortix/native-menu-button', () => ({ NATIVE_MENU_AVAILABLE: true, NativeMenuButton: host('menu') }));
    try {
      await open();
      type Item = { title: string; checked?: boolean; disabled?: boolean; items?: Item[]; onPress?: () => void };
      const items = () => all('menu')[0].props.items as Item[];
      expect(all('button').some((node) => node.props.accessibilityLabel === 'View options')).toBe(false);
      expect(items().map((item) => [item.title, item.disabled, item.items?.find((choice) => choice.checked)?.title])).toEqual([
        ['Sort', false, 'Name, A to Z'],
        ['View', undefined, 'Grid'],
        ['Download all files', false, undefined],
      ]);

      await act(async () => items()[0].items?.[1].onPress?.());
      expect(tiles()).toEqual(['docs, folder', 'beta.ts, 2.0 KB', 'alpha.md, 10 B']);
      await act(async () => items()[1].items?.[1].onPress?.());
      expect(tiles()).toEqual([]);
      await act(async () => items()[2].onPress?.());
      expect(downloads).toEqual([[['w1', 'main', undefined], 'workspace.zip']]);
    } finally {
      mock.module('@/components/kortix/native-menu-button', () => fakes['@/components/kortix/native-menu-button']);
    }
  });
});
