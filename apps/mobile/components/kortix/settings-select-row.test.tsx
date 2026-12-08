/**
 * SettingsSelectRow on a binary without `ExpoUI` (no native dropdown): the
 * choices are rows, the chosen one checked, and a tap picks THAT row. It used
 * to step to the next value on each tap: one tap on Member granted Manager.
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

await mockGraph(['@/components/kortix/settings-list'], [], {
  'react-native': { View: host('view'), Pressable: host('pressable'), ScrollView: host('scroll'), useWindowDimensions: () => ({ width: 400 }) },
  'components/kortix/native-select': { NATIVE_SELECT_AVAILABLE: false, NativeSelect: host('native-select'), VALUE_TRIGGER_HEIGHT: 44 },
  'components/ui/text': { Text: host('text') },
  'components/ui/icon': { Icon: host('icon') },
  'lib/haptics': { haptics: { selection() {}, tap() {} } },
  'lib/utils/index': { cn: (...c: unknown[]) => c.filter(Boolean).join(' ') },
  'components/kortix/surface-context': {
    SurfaceContext: React.createContext('page'),
    rowSurface: () => 'bg-card',
    SHEET_ROW_SURFACE: 'bg-secondary',
  },
});
const { SettingsGroup, SettingsSelectRow } = await import('./settings-list');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

const OPTIONS = [
  { value: 'member', label: 'Member' },
  { value: 'manager', label: 'Manager' },
] as const;

test('without the native dropdown, each choice is a row and a tap picks that row, never the next value', () => {
  const picked: string[] = [];
  act(() => {
    tree = create(
      <SettingsSelectRow label="Workspace role" value="member" options={OPTIONS} onChange={(v) => picked.push(v)} />
    );
  });
  expect(tree!.root.findAll((n: any) => n.type === 'native-select')).toHaveLength(0);
  const rows = tree!.root.findAll((n: any) => n.type === 'pressable');
  const labelOf = (row: any) => row.findAll((n: any) => n.type === 'text').map((n: any) => n.props.children)[0];
  // The setting's label, then one row per choice.
  expect(rows.map(labelOf)).toEqual(['Workspace role', 'Member', 'Manager']);
  // Each choice is a radio of the radiogroup; the chosen one is checked.
  expect(rows.slice(1).map((row: any) => row.props.accessibilityRole)).toEqual(['radio', 'radio']);
  expect(rows[1].props.accessibilityState).toEqual({ disabled: false, checked: true });
  expect(rows[2].props.accessibilityState).toEqual({ disabled: false, checked: false });

  // Tapping the chosen row changes nothing; it does not cycle to Manager.
  act(() => rows[1].props.onPress());
  expect(picked).toEqual([]);
  act(() => rows[2].props.onPress());
  expect(picked).toEqual(['manager']);
});

test('disabled shows the chosen value only, with no choice rows', () => {
  act(() => {
    tree = create(
      <SettingsSelectRow label="Workspace role" value="member" options={OPTIONS} onChange={() => {}} disabled />
    );
  });
  const rows = tree!.root.findAll((n: any) => n.type === 'pressable');
  expect(rows).toHaveLength(1);
  expect(rows[0].props.onPress).toBeUndefined();
});

test('in a group, the label and each choice are separate tiles (the group gap between them)', () => {
  act(() => {
    tree = create(
      <SettingsGroup>
        <SettingsSelectRow label="Workspace role" value="member" options={OPTIONS} onChange={() => {}} />
      </SettingsGroup>
    );
  });
  const group = tree!.root.find((n: any) => n.type === 'view' && n.props.accessibilityRole === 'radiogroup');
  expect(group.props.style).toEqual({ gap: 2 });
  // Three tiles: no outer tile around the whole select.
  const tiles = tree!.root.findAll((n: any) => n.type === 'view' && /rounded-sm/.test(n.props.className ?? ''));
  expect(tiles).toHaveLength(3);
});
