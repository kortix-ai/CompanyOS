import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { type ReactTestInstance, type ReactTestRenderer, act, create } from 'react-test-renderer';

import { mockGraph } from '@/lib/testing/mock-graph';

/**
 * The Secrets page's two value forms, opened the way a person opens them. The
 * shared form may leave a configured secret's value blank, and then sends no
 * value; the personal form always needs one and turns it on. Real: the page
 * and its search helper. Every other import is a stub.
 */

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);

type Save = { onSuccess: () => void; onError: (error: unknown) => void };
/** A mutation that records its input; the test answers the last one. */
const mutation = () => {
  const calls: Array<[unknown, Save]> = [];
  return { calls, isPending: false, mutate: (input: unknown, options: Save) => void calls.push([input, options]) };
};
let upsert: ReturnType<typeof mutation>;
let setPersonal: ReturnType<typeof mutation>;
let secrets: { can_manage: boolean; items: unknown[]; required: string[]; optional: string[] };
const toasts: unknown[][] = [];
let dismissed = 0;

type SheetProps = React.PropsWithChildren<{ ref?: React.Ref<unknown> }>;
function Sheet({ ref, children }: SheetProps) {
  React.useImperativeHandle(ref, () => ({ present() {}, dismiss: () => void (dismissed += 1) }));
  return React.createElement('sheet', null, children);
}
type ListProps = { data: unknown[]; renderItem: (row: unknown, index: number) => React.ReactNode };

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': { View: host('view'), Platform: { OS: 'android' } },
  'react-native-reanimated': { default: { View: host('animated') } },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 34, left: 0, right: 0 }) },
  '@/components/kortix/SheetInput': { SheetTextInput: host('input') },
  '@/components/kortix/confirm-dialog': { useConfirmDialog: () => ({ confirm() {}, dialog: null }) },
  '@/components/kortix/page-content': { PageContent: host('content') },
  '@/components/kortix/page-list': {
    PageList: ({ data, renderItem }: ListProps) =>
      data.map((row, index) => <React.Fragment key={index}>{renderItem(row, index)}</React.Fragment>),
  },
  '@/components/kortix/settings-list': {
    SettingsGroup: host('group'),
    SettingsGroupItem: host('item'),
    SettingsRow: host('row'),
  },
  '@/components/kortix/sheet': {
    KortixBottomSheetModal: Sheet,
    SheetTitleRow: ({ leading, ...props }: { leading?: React.ReactNode }) => React.createElement('title-row', props, leading),
  },
  '@/components/kortix/sheet-parts': { SheetScrollView: host('scroll') },
  '@/components/kortix/sheet-push': { POP_IN: 'pop-in', PUSH_IN: 'push-in', SheetBackButton: host('back') },
  '@/components/kortix/toast-provider': { useToast: () => ({ error: (...args: unknown[]) => void toasts.push(args) }) },
  '@/components/ui/button': { Button: host('button') },
  '@/components/ui/label': { Label: host('label') },
  '@/components/ui/text': { Text: host('text') },
  '@/lib/haptics': { haptics: { tap() {}, selection() {}, medium() {}, warning() {} } },
  '@/lib/utils/theme': { THEME: { light: { background: 'b' }, dark: { background: 'b' } } },
  '@/lib/projects/hooks': {
    useProjectSecrets: () => ({ data: secrets, isPending: false, isError: false, refetch: async () => {} }),
    useUpsertProjectSecret: () => upsert,
    useSetPersonalProjectSecret: () => setPersonal,
    useDeleteProjectSecret: mutation,
    useDeletePersonalProjectSecret: mutation,
  },
};

let SecretsNavPage: typeof import('./SecretsNavPage').SecretsNavPage;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await mockGraph(['@/components/pages/SecretsNavPage'], ['@/lib/ui/search-filter'], fakes);
  ({ SecretsNavPage } = await import('./SecretsNavPage'));
});

let tree: ReactTestRenderer;
const page = () => <SecretsNavPage page={{ id: 'secrets', label: 'Secrets' }} projectId="w1" />;
const open = () =>
  act(async () => {
    tree = create(page());
  });
const update = () => act(async () => tree.update(page()));
beforeEach(() => {
  upsert = mutation();
  setPersonal = mutation();
  secrets = { can_manage: true, items: [], required: [], optional: [] };
  toasts.length = 0;
  dismissed = 0;
});
afterEach(async () => {
  await act(async () => tree.unmount());
});

const all = (type: string, within: ReactTestInstance = tree.root) => within.findAll((node) => node.type === type);
const words = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === 'string' ? child : words(child))).join('');
/** The page has two sheets: Add, then the secret's detail. */
const addSheet = () => all('sheet')[0];
const detailSheet = () => all('sheet')[1];
const row = (label: string) => all('row').find((node) => node.props.label === label)!;
const press = (node: ReactTestInstance) => act(async () => (node.props.onPress as () => void)());
const type = (input: ReactTestInstance, text: string) =>
  act(async () => (input.props.onChangeText as (text: string) => void)(text));

/** One form as a person sees it, and its controls. */
function form(within: ReactTestInstance) {
  const [name, value] = all('input', within);
  const [save] = all('button', within);
  return {
    name,
    value,
    save,
    title: all('title-row', within)[0],
    labels: all('label', within).map(words),
    notes: all('text', all('scroll', within)[0]).map(words),
  };
}
const shared = () => form(addSheet());
const NAME_ERROR = 'Use A–Z, 0–9 and _, starting with a letter. KORTIX_ is reserved.';
const configured = { name: 'API_KEY', configured: true, usable_by_me: true, mine: null, effective_source: 'shared' };

/** The chrome both forms share, whatever they are called. */
function expectChrome(within: ReactTestInstance, nameEditable: boolean) {
  const { name, value, save } = form(within);
  expect(name.props).toMatchObject({
    mono: true,
    editable: nameEditable,
    placeholder: 'STRIPE_API_KEY',
    autoCapitalize: 'characters',
    autoCorrect: false,
    accessibilityLabel: 'Secret name',
  });
  expect(value.props).toMatchObject({ secureTextEntry: true, autoCapitalize: 'none', autoCorrect: false });
  expect(all('scroll', within)[0].props).toMatchObject({
    style: { flex: 1 },
    contentContainerStyle: { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16, gap: 8 },
    showsVerticalScrollIndicator: false,
    keyboardShouldPersistTaps: 'handled',
  });
  expect(save.props).toMatchObject({ size: 'lg', className: 'rounded-full' });
  // The save footer is pinned under the scroll view, above the safe area.
  expect(save.parent?.parent?.props).toMatchObject({ className: 'px-4 pt-3', style: { paddingBottom: 50 } });
}

describe('shared value form', () => {
  test('a new secret needs a valid name and a value, and sends both', async () => {
    await open();
    expect(shared().title.props.title).toBe('Add a secret');
    expect(shared().labels).toEqual(['Name', 'Value']);
    expect(shared().notes).toEqual(['Encrypted at rest and never shown again.']);
    expect(shared().value.props).toMatchObject({ placeholder: 'Paste the secret value…', accessibilityLabel: 'Secret value' });
    expect(all('back', addSheet())).toHaveLength(0);
    expectChrome(addSheet(), true);
    expect(words(shared().save)).toBe('Save shared value');

    await type(shared().value, 'sk-1');
    expect(shared().save.props.disabled).toBe(true); // no name yet, and no error for an empty one

    await type(shared().name, 'stripe-api key_1');
    expect(shared().name.props.value).toBe('STRIPEAPIKEY_1');
    expect(shared().save.props.disabled).toBe(false);

    await type(shared().value, '   ');
    expect(shared().save.props.disabled).toBe(true);
    await press(shared().save);
    expect(upsert.calls).toEqual([]);

    await type(shared().value, ' sk-1 ');
    await press(shared().save);
    expect(upsert.calls.map(([input]) => input)).toEqual([{ name: 'STRIPEAPIKEY_1', value: ' sk-1 ' }]);
  });

  test.each(['1KEY', 'KORTIX_TOKEN', 'A'.repeat(65)])('the name %s is refused with the reason', async (name) => {
    await open();
    await type(shared().value, 'sk-1');
    await type(shared().name, name);
    expect(shared().notes).toEqual([NAME_ERROR, 'Encrypted at rest and never shown again.']);
    expect(shared().save.props.disabled).toBe(true);
  });

  test('a configured secret keeps its value when the field is blank, and sends a typed one', async () => {
    secrets.items = [configured];
    await open();
    await press(row('API_KEY'));
    await press(row('Edit shared value'));
    const edit = () => form(detailSheet());
    expect(edit().title.props.title).toBe('Edit shared value');
    expect(edit().labels).toEqual(['Name', 'New value']);
    expect(edit().value.props).toMatchObject({ placeholder: 'Leave blank to keep current', accessibilityLabel: 'New secret value' });
    expect(edit().name.props.value).toBe('API_KEY');
    expectChrome(detailSheet(), false);

    await press(edit().save);
    await type(edit().value, '  ');
    await press(edit().save);
    await type(edit().value, 'sk-2');
    await press(edit().save);
    expect(upsert.calls.map(([input]) => input)).toEqual([{ name: 'API_KEY' }, { name: 'API_KEY' }, { name: 'API_KEY', value: 'sk-2' }]);
  });

  test('a listed secret with no shared value needs one', async () => {
    secrets.required = ['API_KEY'];
    await open();
    await press(row('API_KEY'));
    await press(row('Set shared value'));
    const set = () => form(detailSheet());
    expect(set().title.props.title).toBe('Set shared value');
    expect(set().labels).toEqual(['Name', 'Value']);
    expect(set().save.props.disabled).toBe(true);
    await type(set().value, 'sk-3');
    expect(set().save.props.disabled).toBe(false);
  });

  test('a save in flight disables the button; a failure toasts and keeps the form, a success closes it', async () => {
    await open();
    await type(shared().name, 'API_KEY');
    await type(shared().value, 'sk-1');
    await press(shared().save);
    const [, { onError, onSuccess }] = upsert.calls[0];

    upsert.isPending = true;
    await update();
    expect(words(shared().save)).toBe('Saving…');
    expect(shared().save.props.disabled).toBe(true);
    await press(shared().save);
    expect(upsert.calls).toHaveLength(1);

    await act(async () => onError(new Error('No access')));
    await act(async () => onError(undefined));
    expect(toasts).toEqual([
      ['Unable to save the secret', { description: 'No access' }],
      ['Unable to save the secret', { description: 'Try again.' }],
    ]);
    expect(dismissed).toBe(0);
    await act(async () => onSuccess());
    expect(dismissed).toBe(1);
  });
});

describe('personal value form', () => {
  const personal = () => form(addSheet());
  beforeEach(() => {
    secrets.can_manage = false;
  });

  test('a member adds their own value: it is required and it is turned on', async () => {
    await open();
    expect(personal().title.props.title).toBe('Add your value');
    expect(personal().labels).toEqual(['Name', 'Your value']);
    expect(personal().notes).toEqual(['Only used in your own sessions. Other members never see it.']);
    expect(personal().value.props).toMatchObject({ placeholder: 'Paste your value…', accessibilityLabel: 'Your secret value' });
    expectChrome(addSheet(), true);
    expect(words(personal().save)).toBe('Use my own value');

    await type(personal().name, 'my-key');
    expect(personal().name.props.value).toBe('MYKEY');
    expect(personal().save.props.disabled).toBe(true);
    await type(personal().value, 'mine');
    await press(personal().save);
    expect(setPersonal.calls.map(([input]) => input)).toEqual([{ name: 'MYKEY', value: 'mine', active: true }]);
    expect(upsert.calls).toEqual([]);
  });

  test('a reserved name disables the save and, unlike the shared form, shows no reason', async () => {
    await open();
    await type(personal().value, 'mine');
    await type(personal().name, 'KORTIX_TOKEN');
    expect(personal().save.props.disabled).toBe(true);
    expect(personal().notes).toEqual(['Only used in your own sessions. Other members never see it.']);
  });

  test('an own value always needs a new value, also when the shared one is configured', async () => {
    secrets.items = [{ ...configured, mine: { updated_at: '2026-01-01' } }];
    await open();
    await press(row('API_KEY'));
    await press(row('Edit my value'));
    const edit = () => form(detailSheet());
    expect(edit().title.props.title).toBe('Your value');
    expectChrome(detailSheet(), false);
    expect(edit().save.props.disabled).toBe(true);
    await type(edit().value, '  ');
    expect(edit().save.props.disabled).toBe(true);
    await type(edit().value, 'mine');
    await press(edit().save);
    expect(setPersonal.calls.map(([input]) => input)).toEqual([{ name: 'API_KEY', value: 'mine', active: true }]);
  });

  test('a save in flight disables the button; a failure toasts and keeps the form, a success closes it', async () => {
    await open();
    await type(personal().name, 'API_KEY');
    await type(personal().value, 'mine');
    await press(personal().save);
    const [, { onError, onSuccess }] = setPersonal.calls[0];

    setPersonal.isPending = true;
    await update();
    expect(words(personal().save)).toBe('Saving…');
    expect(personal().save.props.disabled).toBe(true);

    await act(async () => onError(new Error('No access')));
    expect(toasts).toEqual([['Unable to save your value', { description: 'No access' }]]);
    expect(dismissed).toBe(0);
    await act(async () => onSuccess());
    expect(dismissed).toBe(1);
  });
});

test('a form opened from a secret goes back to its detail, by Back, by close and by a saved value', async () => {
  secrets.items = [configured];
  await open();
  await press(row('API_KEY'));
  const inDetail = () => all('row', detailSheet()).some((node) => node.props.label === 'Edit shared value');
  expect(all('animated', detailSheet())[0].props.entering).toBeUndefined();

  await press(row('Edit shared value'));
  expect(all('animated', detailSheet())[0].props.entering).toBe('push-in');
  expect(inDetail()).toBe(false);
  await press(all('back', detailSheet())[0]);
  expect(inDetail()).toBe(true);
  expect(all('animated', detailSheet())[0].props.entering).toBe('pop-in');

  await press(row('Set my value'));
  await act(async () => (form(detailSheet()).title.props.onClose as () => void)());
  expect(inDetail()).toBe(true);

  await press(row('Edit shared value'));
  await press(form(detailSheet()).save);
  await act(async () => upsert.calls[0][1].onSuccess());
  expect(inDetail()).toBe(true);
  expect(dismissed).toBe(0);
});
