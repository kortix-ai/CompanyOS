/**
 * TextShimmer: one band of light sweeps over the label on the UI thread. Reduced
 * motion, a finished turn and a label that is not the live one draw still text
 * in the base token colour, with no mask, gradient or loop.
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
mock.module('@react-native-masked-view/masked-view', () => ({
  default: ({ maskElement, children, ...props }: HostProps & { maskElement?: React.ReactNode }) =>
    React.createElement('masked-view', props, maskElement, children),
}));
mock.module('expo-linear-gradient', () => ({ LinearGradient: host('linear-gradient') }));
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
  withDelay: (...args: unknown[]) => args,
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
/** The sweep needs the label's width: fake the layout event. */
const layout = () => act(() => tree!.root.findByType('masked-view' as never).props.onLayout({ nativeEvent: { layout: { width: 80 } } }));
const types = () => tree!.root.findAll(() => true).map((node: { type: unknown }) => String(node.type));

describe('TextShimmer while motion is on', () => {
  test('ios: one band sweeps over the masked label, from its left edge to its right', () => {
    platform.OS = 'ios';
    act(() => {
      tree = create(render('Working'));
    });
    expect(repeats).toHaveLength(0);
    layout();
    expect(repeats).toHaveLength(1);
    const [[sweep]] = repeats[0] as [[unknown[]]];
    expect(sweep[0]).toBe(80);
    expect(tree!.root.findByType('linear-gradient' as never).props.colors).toEqual(['black@0', 'black', 'black@0']);
  });

  test('android: renders a GPU opacity pulse without MaskedView or LinearGradient', () => {
    platform.OS = 'android';
    act(() => {
      tree = create(render('Working'));
    });
    expect(types()).not.toContain('masked-view');
    expect(types()).not.toContain('linear-gradient');
    expect(types()).toContain('animated-view');
    expect(repeats).toHaveLength(1);
    const [[down, up]] = repeats[0] as [[unknown[], unknown[]]];
    expect(down[0]).toBe(0.52);
    expect(up[0]).toBe(1);
    expect(tree!.root.findByType('text' as never).props.children).toBe('Working');
  });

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
  test('draws the base text with no sweep', () => {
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

  test('loop motion true -> false -> true toggles sweep and still without a hook-count crash', () => {
    platform.OS = 'ios';
    act(() => {
      tree = create(withLoop(true));
    });
    layout();
    expect(repeats).toHaveLength(1);
    act(() => tree!.update(withLoop(false)));
    expect(cancels).toBeGreaterThan(0);
    expect(tree!.root.findByType('text' as never).props.style).toEqual([undefined, { color: 'gray' }]);
    act(() => tree!.update(withLoop(true)));
    expect(repeats).toHaveLength(2);
    expect(types()).toContain('masked-view');
  });

  test('tool motion true -> false on a mounted shimmer cancels animation without crashing', () => {
    const tool = (value: boolean) =>
      React.createElement(ToolMotionContext.Provider, { value }, render('Running command'));
    act(() => {
      tree = create(tool(true));
    });
    layout();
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
