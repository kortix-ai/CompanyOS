/** The busy indicator: quiet monochrome status text, no dot matrix and no shimmer. */

import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

mock.module('react-native', () => ({ View: host('view') }));
mock.module('@/components/kortix/text-shimmer', () => ({ TextShimmer: host('text-shimmer') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/session/dot-matrix/session-dot-matrix', () => ({ SessionDotMatrix: host('dot-matrix') }));
mock.module('@/components/session/tool/shared/styles', () => ({
  FONT_MEDIUM: 'Roobert-Medium',
  monoFont: 'RoobertMono-Regular',
  TURN_TYPE: { sm: { lineHeight: 20 }, xs: { lineHeight: 16 } },
  useTurnPalette: () => ({ mutedForeground: 'gray', muted70: 'gray', muted50: 'lightgray' }),
}));

let SessionBusyIndicator: typeof import('./session-busy-indicator').SessionBusyIndicator;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ SessionBusyIndicator } = await import('./session-busy-indicator'));
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

describe('SessionBusyIndicator', () => {
  test('draws nothing without an honest status — never the old Thinking fallback', () => {
    act(() => {
      tree = create(React.createElement(SessionBusyIndicator, {}));
    });
    expect(tree!.toJSON()).toBeNull();
  });

  test('renders a quiet monochrome status line with no dot matrix and no shimmer', () => {
    act(() => {
      tree = create(React.createElement(SessionBusyIndicator, { statusText: 'Reading files' }));
    });
    const types = tree!.root.findAll(() => true).map((node: { type: unknown }) => String(node.type));
    expect(types).not.toContain('dot-matrix');
    expect(types).not.toContain('text-shimmer');
    expect(tree!.root.findAllByType('text' as never).some((node) => node.props.children === 'Reading files')).toBe(true);
  });

  test('renders retry label when provided', () => {
    act(() => {
      tree = create(React.createElement(SessionBusyIndicator, { retryLabel: 'Retrying (2)…' }));
    });
    expect(tree!.root.findAllByType('text' as never).some((node) => node.props.children === 'Retrying (2)…')).toBe(true);
  });
});
