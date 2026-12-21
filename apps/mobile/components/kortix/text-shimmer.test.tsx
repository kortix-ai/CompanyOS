/**
 * TextShimmer: both iOS and Android pulse opacity on the UI thread with zero
 * `RNCMaskedView` offscreen bitmap pass. Reduced motion and finished turns draw
 * still text in the base token colour.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

const platform = { OS: 'ios' };
const repeats: unknown[][] = [];
let cancels = 0;
let reduceMotion = false;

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
mock.module('@/lib/session/activity', () => ({
  SHIMMER: { sweepMs: 2000, holdMs: 500, spreadPerChar: 2 },
}));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: { linear: 'linear', ease: 'ease', inOut: (easing: unknown) => easing },
  cancelAnimation: () => {
    cancels += 1;
  },
  useAnimatedStyle: () => ({ opacity: 1 }),
  useReducedMotion: () => reduceMotion,
  useSharedValue: (value: unknown) => React.useRef({ value }).current,
  withRepeat: (...args: unknown[]) => {
    repeats.push(args);
    return {};
  },
  withSequence: (...args: unknown[]) => args,
  withTiming: (...args: unknown[]) => args,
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
  repeats.length = 0;
  cancels = 0;
  reduceMotion = false;
  platform.OS = 'ios';
});
afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

const render = (label: string, props: Record<string, unknown> = {}) =>
  React.createElement(TextShimmer as unknown as React.ComponentType<Record<string, unknown>>, props, label);
const types = () => tree!.root.findAll(() => true).map((node: { type: unknown }) => String(node.type));

describe('TextShimmer while motion is on', () => {
  for (const os of ['ios', 'android']) {
    test(`${os}: pulses opacity on UI thread with no RNCMaskedView offscreen pass`, () => {
      platform.OS = os;
      act(() => {
        tree = create(render('Working'));
      });
      expect(types()).not.toContain('masked-view');
      expect(types()).not.toContain('linear-gradient');
      expect(types()).toContain('animated-view');
      expect(repeats.length).toBe(1);
      expect(tree!.root.findByType('text' as never).props.style).toEqual([undefined, { color: 'black' }]);
    });
  }

  for (const os of ['ios', 'android']) {
    test(`${os}: OS reduce motion draws still base text with no animation`, () => {
      platform.OS = os;
      reduceMotion = true;
      act(() => {
        tree = create(render('Working'));
      });
      expect(repeats).toHaveLength(0);
      expect(types()).not.toContain('masked-view');
      expect(types()).not.toContain('linear-gradient');
      const textNode = tree!.root.findByType('text' as never);
      expect(textNode.props.children).toBe('Working');
      expect(textNode.props.style).toEqual([undefined, { color: 'gray' }]);
    });
  }
});

describe('a shimmer that does not own the turn (loop motion off)', () => {
  test('draws the base text with no pulse or repeat', () => {
    act(() => {
      tree = create(React.createElement(LoopMotionContext.Provider, { value: false }, render('Running command')));
    });
    expect(repeats).toHaveLength(0);
    expect(types()).not.toContain('masked-view');
    expect(types()).not.toContain('linear-gradient');
    expect(tree!.root.findByType('text' as never).props.children).toBe('Running command');
  });
});

describe('a mounted shimmer whose contexts flip', () => {
  const withLoop = (value: boolean) =>
    React.createElement(LoopMotionContext.Provider, { value }, render('Running command'));

  test('loop motion true -> false -> true toggles pulse and still without a hook-count crash', () => {
    platform.OS = 'ios';
    act(() => {
      tree = create(withLoop(true));
    });
    expect(repeats).toHaveLength(1);
    act(() => tree!.update(withLoop(false)));
    expect(cancels).toBeGreaterThan(0);
    expect(tree!.root.findByType('text' as never).props.style).toEqual([undefined, { color: 'gray' }]);
    act(() => tree!.update(withLoop(true)));
    expect(repeats).toHaveLength(2);
    expect(tree!.root.findByType('text' as never).props.style).toEqual([undefined, { color: 'black' }]);
  });

  test('tool motion true -> false on a mounted shimmer cancels animation without crashing', () => {
    const tool = (value: boolean) =>
      React.createElement(ToolMotionContext.Provider, { value }, render('Running command'));
    act(() => {
      tree = create(tool(true));
    });
    expect(repeats).toHaveLength(1);
    act(() => tree!.update(tool(false)));
    expect(cancels).toBeGreaterThan(0);
    expect(tree!.root.findByType('text' as never).props.style).toEqual([undefined, { color: 'gray' }]);
  });
});

describe('a tool row in a finished turn (motion off)', () => {
  const still = (child: React.ReactElement) =>
    React.createElement(ToolMotionContext.Provider, { value: false }, child);

  for (const os of ['android', 'ios']) {
    test(`${os}: TextShimmer draws the same text with no animation, mask or gradient`, () => {
      platform.OS = os;
      act(() => {
        tree = create(still(render('Running command')));
      });
      expect(repeats).toHaveLength(0);
      expect(types()).not.toContain('masked-view');
      expect(types()).not.toContain('linear-gradient');
      expect(tree!.root.findByType('text' as never).props.children).toBe('Running command');
    });
  }

  test('RunningLoader keeps its box but draws no spinner', () => {
    act(() => {
      tree = create(still(React.createElement(RunningLoader, { size: 12 })));
    });
    expect(types()).not.toContain('lottie');
    expect(tree!.root.findByType('view' as never).props.style).toEqual({ width: 12, height: 12 });
  });

  test('RunningLoader draws the spinner while motion is on', () => {
    act(() => {
      tree = create(React.createElement(RunningLoader, { size: 12 }));
    });
    expect(types()).toContain('lottie');
  });
});
