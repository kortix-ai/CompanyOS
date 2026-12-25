/**
 * TextShimmer renders crisp static monochrome text with no sweep, mask, or
 * pulse animation on either platform. RunningLoader still respects
 * ToolMotionContext.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

const platform = { OS: 'ios' };

mock.module('react-native', () => ({
  Platform: platform,
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  View: host('view'),
}));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('lottie') }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/utils/theme', () => ({
  THEME: {
    light: { foreground: 'black', mutedForeground: 'gray' },
    dark: { foreground: 'white', mutedForeground: 'silver' },
  },
  withAlpha: (color: string, alpha: number) => `${color}@${alpha}`,
}));

let TextShimmer: typeof import('./text-shimmer').TextShimmer;
let ToolMotionContext: typeof import('./text-shimmer').ToolMotionContext;
let LoopMotionContext: typeof import('./text-shimmer').LoopMotionContext;
let RunningLoader: typeof import('./text-shimmer').RunningLoader;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ TextShimmer, ToolMotionContext, LoopMotionContext, RunningLoader } = await import('./text-shimmer'));
});

let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  platform.OS = 'ios';
});
afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

const render = (label: string, props: Record<string, unknown> = {}) =>
  React.createElement(TextShimmer as unknown as React.ComponentType<Record<string, unknown>>, props, label);
const types = () => tree!.root.findAll(() => true).map((node: { type: unknown }) => String(node.type));

describe('TextShimmer', () => {
  for (const os of ['ios', 'android']) {
    test(`${os}: renders still base text without MaskedView, LinearGradient, or shimmer animation`, () => {
      platform.OS = os;
      act(() => {
        tree = create(render('Working'));
      });
      expect(types()).not.toContain('masked-view');
      expect(types()).not.toContain('linear-gradient');
      expect(types()).not.toContain('animated-view');
      const textNode = tree!.root.findByType('text' as never);
      expect(textNode.props.children).toBe('Working');
      expect(textNode.props.style).toEqual([undefined, { color: 'gray' }]);
    });
  }

  test('supports muted tone and preserves context compatibility', () => {
    act(() => {
      tree = create(
        React.createElement(
          LoopMotionContext.Provider,
          { value: false },
          render('Reading files', { tone: 'muted' }),
        ),
      );
    });
    const textNode = tree!.root.findByType('text' as never);
    expect(textNode.props.children).toBe('Reading files');
    expect(textNode.props.style).toEqual([undefined, { color: 'gray@0.7' }]);
  });
});

describe('RunningLoader', () => {
  const still = (child: React.ReactElement) =>
    React.createElement(ToolMotionContext.Provider, { value: false }, child);

  test('keeps its box but draws no spinner when tool motion is off', () => {
    act(() => {
      tree = create(still(React.createElement(RunningLoader, { size: 12 })));
    });
    expect(types()).not.toContain('lottie');
    expect(tree!.root.findByType('view' as never).props.style).toEqual({ width: 12, height: 12 });
  });

  test('draws the spinner while tool motion is on', () => {
    act(() => {
      tree = create(React.createElement(RunningLoader, { size: 12 }));
    });
    expect(types()).toContain('lottie');
  });
});
