import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { readFileSync } from 'node:fs';

const projectId = '11111111-1111-4111-8111-111111111111';
let notification: Record<string, unknown>;
let focused = true;
const inboxOptions: Array<Record<string, unknown>> = [];
const rowProps: Array<{ onPress(): void; accessibilityHint?: string; value?: string }> = [];
const buttonProps: Array<{ onPress?: () => void; disabled?: boolean; accessibilityLabel?: string }> = [];
const reads: unknown[] = [];
let markAllCalls = 0;
let resolveMarkAll: (() => void) | undefined;
const native: unknown[] = [];
const Empty = () => null;
const Children = ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children);
const fakes: Record<string, Record<string, unknown>> = {
  'react-native': { View: Children, RefreshControl: Empty },
  'expo-router': { useIsFocused: () => focused },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  '@kortix/sdk/react': {
    useNotificationInbox: (opts: Record<string, unknown>) => {
      inboxOptions.push(opts);
      return {
        data: { notifications: [notification] },
        unreadCount: 1,
        isPending: false,
        isError: false,
        refetch: async () => {},
        markAllRead: () => {
          markAllCalls += 1;
          return new Promise<void>((resolve) => {
            if (resolveMarkAll) resolveMarkAll = resolve;
            else resolve();
          });
        },
        markRead: async (ids: unknown) => {
          reads.push(ids);
        },
      };
    },
  },
  '@/components/ui/button': {
    Button: (props: { onPress?: () => void; disabled?: boolean; accessibilityLabel?: string }) => {
      buttonProps.push(props);
      return null;
    },
  },
  '@/components/kortix/page-header': {
    PageHeader: ({ rightActions }: { rightActions?: React.ReactNode }) => React.createElement(React.Fragment, null, rightActions),
  },
  '@/components/kortix/page-list': {
    PageList: ({
      data,
      renderItem,
      keyExtractor,
    }: {
      data?: unknown[];
      renderItem?: (item: unknown, index: number) => React.ReactNode;
      keyExtractor?: (item: unknown, index: number) => string;
    }) =>
      React.createElement(
        React.Fragment,
        null,
        (data ?? []).map((item, index) =>
          React.createElement(React.Fragment, { key: keyExtractor ? keyExtractor(item, index) : index }, renderItem?.(item, index)),
        ),
      ),
  },
  '@/components/kortix/settings-list': {
    SettingsGroupItem: Children,
    SettingsRow: (props: { onPress(): void; accessibilityHint?: string; value?: string }) => {
      rowProps.push(props);
      return null;
    },
  },
  '@/components/kortix/toast-provider': { useToast: () => ({ error() {} }) },
  '@/components/session/ProjectRoutes': { useCoveringRoute() {}, useProjectRoute: () => ({ openDrawer() {} }), useProjectDrawerOpen: () => false },
  '@/contexts': { useAuthContext: () => ({ user: { id: 'synthetic-user' } }) },
  '@/lib/haptics': { haptics: { tap() {} } },
  '@/lib/utils/index': { cn: (...parts: string[]) => parts.join(' ') },
  '@/lib/utils/theme': { THEME: { dark: { mutedForeground: 'black' }, light: { mutedForeground: 'black' } } },
  '@/stores/push-store': { usePushStore: { getState: () => ({ requestOpen: (...target: unknown[]) => native.push(target) }) } },
};
const real = new Set(['react', '@kortix/sdk', '@/lib/notifications/inbox', '@/lib/session/session-list']);
const source = readFileSync(`${import.meta.dir}/InboxPage.tsx`, 'utf8');
for (const [, names, name] of source.matchAll(/import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  if (real.has(name)) continue;
  const values: Record<string, unknown> = { ...fakes[name] };
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key && !(key in values)) values[key] = Empty;
  }
  mock.module(name, () => values);
}
let Page: typeof import('./InboxPage').InboxPage;
let tree: ReturnType<typeof create>;
beforeAll(async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
  Page = (await import('./InboxPage')).InboxPage;
});
beforeEach(() => {
  focused = true;
  inboxOptions.length = 0;
  rowProps.length = reads.length = native.length = buttonProps.length = 0;
  markAllCalls = 0;
  resolveMarkAll = undefined;
  notification = { id: 'synthetic-note', kind: 'question', title: 'Review source', body: 'Confirm it.', project_id: projectId, project_name: 'Synthetic project', session_id: 'synthetic-session', trigger_slug: null, actor_user_id: null, url: `/projects/${projectId}/sessions/synthetic-session`, read: false, created_at: '2026-10-29T00:00:00Z' };
});
afterEach(async () => { await act(async () => tree?.unmount()); });
async function tapRow() {
  await act(async () => { tree = create(React.createElement(Page)); });
  expect(rowProps).toHaveLength(1);
  await act(async () => { rowProps[0]!.onPress(); });
}

test('a session notification marks read and opens its session natively', async () => {
  await tapRow();
  expect(reads).toEqual([['synthetic-note']]);
  expect(native).toEqual([[projectId, 'synthetic-session']]);
  expect(rowProps[0]!.accessibilityHint).toBe('Opens the session');
  expect(inboxOptions.at(-1)).toMatchObject({ userId: 'synthetic-user', poll: true });
});

test('pauses polling while blurred without clearing userId (L6)', async () => {
  focused = false;
  await act(async () => { tree = create(React.createElement(Page)); });
  expect(inboxOptions.at(-1)).toMatchObject({ userId: 'synthetic-user', poll: false });
});

test('rapid double tap on Mark all as read sends only one request (M1)', async () => {
  resolveMarkAll = () => {};
  await act(async () => { tree = create(React.createElement(Page)); });
  const markAllBtn = buttonProps.find((b) => b.accessibilityLabel === 'Mark all as read')!;
  await act(async () => {
    markAllBtn.onPress?.();
    markAllBtn.onPress?.();
  });
  expect(markAllCalls).toBe(1);
  expect(buttonProps.at(-1)?.disabled).toBe(true);
  await act(async () => { resolveMarkAll?.(); });
});
