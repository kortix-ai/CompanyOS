/**
 * SessionActionsSheet opened straight on a page by an iOS menu
 * (`present(session, { page })`): that page is the sheet's root. It shows the
 * close button, never Back to the options list. Back from a file's diff
 * still returns to View changes. The string form keeps Back to the options.
 * Real: the sheet and `lib/session/session-actions`. Stubbed: the rest.
 */
import { afterEach, expect, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';

const host =
  (name: string) =>
  ({ children, ...props }: { children?: React.ReactNode }) =>
    React.createElement(name, props, children);

let sheetProps: { title?: string; titleLeading?: React.ReactElement<{ onPress: () => void }> } = {};
let openFile: ((file: unknown) => void) | undefined;

// The open thread's state, as `SessionActionsLiveBridge` writes it to the provider's store.
const live = {
  activeSessionId: 'r-1',
  sandboxUrl: 'https://sandbox.invalid',
  canOpenChangeRequest: false,
  canCompact: false,
  busy: false,
  compacting: false,
  changes: { pending: false, error: false, count: 1 },
};

await mockGraph(['@/components/session/SessionActionsSheet'], ['@/lib/session/session-actions'], {
  'components/session/use-session-actions': {
    NO_SESSION_ACTIONS_LIVE: null,
    SESSION_DELETE_MESSAGE: '',
    useSessionActionsContext: () => ({}),
    useSessionMenuSnapshot: () => ({ live, activeSession: null }),
  },
  'react-native': { View: host('view') },
  'react-native-reanimated': { default: { View: host('animated') } },
  'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
  '@tanstack/react-query': {
    useQueryClient: () => ({ getQueryCache: () => ({ subscribe: () => () => {} }) }),
  },
  'components/kortix/sheet': {
    KortixBottomSheetModal: React.forwardRef(function Sheet(props: any, ref) {
      React.useImperativeHandle(ref, () => ({ present() {}, dismiss() {}, snapToPosition() {}, snapToIndex() {} }));
      sheetProps = props;
      return React.createElement('sheet', null, props.children);
    }),
    useCloseThen: () => ({ deferAfterClose() {}, takeAfterClose: () => null }),
    useContentSheetBottomInset: () => 0,
  },
  'components/kortix/sheet-parts': { SheetScrollView: host('scroll') },
  'components/kortix/sheet-push': { SheetBackButton: host('back'), POP_IN: undefined, PUSH_IN: undefined },
  'components/kortix/confirm-dialog': { useConfirmDialog: () => ({ confirm() {}, dialog: null }) },
  'components/kortix/pending-confirm-dialog': { PendingConfirmDialog: () => null },
  'components/session/SessionChangesView': {
    SessionChangesList: (props: { onOpenFile: (file: unknown) => void }) => {
      openFile = props.onOpenFile;
      return null;
    },
    SessionChangeFileView: () => null,
  },
  'components/session/SessionRuntime': { useSessionRuntime: () => null },
  'hooks/useSessionChanges': {
    useSessionChanges: () => ({ isPending: false, isError: false, data: { count: 1 }, refetch() {} }),
  },
  'lib/projects/hooks': { cachedSessionRow: () => undefined },
  'lib/haptics': { haptics: { medium() {}, tap() {}, warning() {} } },
  'lib/session/session-list': { sessionDisplayStatus: () => 'idle', sessionDisplayTitle: () => 'Plan' },
});
const { SessionActionsSheet } = await import('./SessionActionsSheet');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  sheetProps = {};
  openFile = undefined;
});

const session = { session_id: 's-1', runtime_session_id: 'r-1' } as any;
const actions = { deletePending: false } as any;

function mount() {
  const ref = React.createRef<any>();
  act(() => {
    tree = create(<SessionActionsSheet ref={ref} projectId="p-1" actions={actions} />);
  });
  return ref;
}

test('opened on View changes: no Back on the page; a file pushes Back, which returns to View changes', () => {
  const ref = mount();
  act(() => ref.current.present(session, { page: 'changes' }));
  expect(sheetProps.title).toBe('Changes');
  expect(sheetProps.titleLeading).toBeUndefined();

  act(() => openFile!({ name: 'a.ts', path: 'a.ts' }));
  expect(sheetProps.title).toBe('a.ts');
  expect(sheetProps.titleLeading).toBeDefined();

  act(() => sheetProps.titleLeading!.props.onPress());
  expect(sheetProps.title).toBe('Changes');
  expect(sheetProps.titleLeading).toBeUndefined();
});

test('opened on Share from a native menu: no Back to the options', () => {
  const ref = mount();
  act(() => ref.current.present(session, { page: 'share' }));
  expect(sheetProps.title).toBe('Share session');
  expect(sheetProps.titleLeading).toBeUndefined();
});

test('the string form keeps Back to the options', () => {
  const ref = mount();
  act(() => ref.current.present(session, 'share'));
  expect(sheetProps.titleLeading).toBeDefined();
  act(() => sheetProps.titleLeading!.props.onPress());
  expect(sheetProps.title).toBe('Plan');
});
