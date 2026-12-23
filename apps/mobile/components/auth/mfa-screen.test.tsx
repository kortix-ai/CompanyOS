/** The 2FA screen's number pad: when it checks a code, and what a failure leaves. */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const none = () => null;

const checked: string[] = [];
let answer: (error: { code?: string } | null) => void = none;
let clipboard = '';

mock.module('react-native', () => ({ View: host('view') }));
mock.module('expo-router', () => ({ Stack: { Screen: none }, useRouter: () => ({ back: none }) }));
mock.module('expo-status-bar', () => ({ StatusBar: none }));
mock.module('expo-clipboard', () => ({ getStringAsync: async () => clipboard }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
const t = (key: string) => key;
mock.module('react-i18next', () => ({ useTranslation: () => ({ t }) }));
mock.module('@/components/kortix/code-dots', () => ({
  CODE_LENGTH: 6,
  codeDigits: (text: string) => text.replace(/\D/g, '').slice(0, 6),
  CodeDots: host('dots'),
}));
mock.module('@/components/kortix/number-pad', () => ({ NumberPad: host('pad') }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/haptics', () => ({ haptics: { error: none } }));
mock.module('@/hooks/useSignOutAndRoute', () => ({
  useSignOutAndRoute: () => ({ signingOut: false, signOutAndRoute: none }),
}));
const verifyTotp = (code: string) => {
  checked.push(code);
  return new Promise((resolve) => {
    answer = resolve;
  });
};
mock.module('@/contexts', () => ({ useAuthContext: () => ({ verifyTotp }) }));

let MfaScreen: typeof import('./MfaScreen').MfaScreen;
let tree: ReactTestRenderer;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ MfaScreen } = await import('./MfaScreen'));
});
afterEach(() => {
  act(() => tree.unmount());
  checked.length = 0;
});

const render = () => act(() => void (tree = create(<MfaScreen />)));
const pad = () => tree.root.findByType('pad' as never).props;
const dots = () => tree.root.findByType('dots' as never).props;

test('digits tapped within one frame all count, and the sixth checks the code once', () => {
  render();
  const { onDigit } = pad();
  act(() => {
    for (const d of '1234567') onDigit(d);
  });
  expect(checked).toEqual(['123456']);
  expect(pad().disabled).toBe(true);
});

test('a wrong code clears the rings and the next one can be typed', async () => {
  render();
  act(() => {
    for (const d of '111111') pad().onDigit(d);
  });
  await act(async () => answer({ code: 'mfa_verification_failed' }));
  expect({ value: dots().value, invalid: dots().invalid }).toEqual({ value: '', invalid: true });

  act(() => pad().onDigit('2'));
  expect({ value: dots().value, invalid: dots().invalid }).toEqual({ value: '2', invalid: false });
  act(() => pad().onDelete());
  expect(dots().value).toBe('');
});

test('a pasted code is cleaned and checked', async () => {
  clipboard = '123 456\n';
  render();
  await act(async () => pad().onPaste());
  expect(checked).toEqual(['123456']);
});
