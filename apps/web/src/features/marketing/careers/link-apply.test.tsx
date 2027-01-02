import { afterAll, afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';

import { SAMPLE_LINKS } from './link-apply-sample';

const win = new Window({ url: 'http://localhost/careers' });
const GLOBALS = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  MutationObserver: win.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const originals = Object.keys(GLOBALS).map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
for (const [name, value] of Object.entries(GLOBALS)) {
  Object.defineProperty(globalThis, name, { value, configurable: true });
}

// React reads `window` when it loads, so these load after the globals above.
const { createRoot } = await import('react-dom/client');
const { default: CareersRoute } = await import('@/app/[locale]/(public)/(seo)/careers/page');
const { CareersPage } = await import('./careers-page');
const { LinkApply, publicWorkLink } = await import('./link-apply');

let root: Root;
const fetchSpy = spyOn(globalThis, 'fetch');

beforeEach(() => {
  jest.useFakeTimers();
  fetchSpy.mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  jest.useRealTimers();
});
afterAll(() => {
  fetchSpy.mockRestore();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(node));
  return host;
}

function find<T extends Element>(host: Element, selector: string): T {
  const element = host.querySelector<T>(selector);
  if (!element) throw new Error(`missing ${selector}`);
  return element;
}

const field = (host: Element) => find<HTMLInputElement>(host, '#work-link');
const submitButton = (host: Element) => find<HTMLButtonElement>(host, 'button[type="submit"]');

function type(host: Element, value: string) {
  const input = field(host);
  const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  act(() => {
    setValue?.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

const submit = (host: Element) =>
  act(async () => {
    find(host, 'form').dispatchEvent(
      new window.Event('submit', { bubbles: true, cancelable: true }),
    );
  });

const settle = () =>
  act(async () => {
    jest.advanceTimersByTime(5_000);
  });

describe('the /careers gate', () => {
  const env = process.env as Record<string, string | undefined>;
  const { NODE_ENV, CAREERS_LINK_APPLY } = env;
  afterEach(() => {
    env.NODE_ENV = NODE_ENV;
    if (CAREERS_LINK_APPLY === undefined) delete env.CAREERS_LINK_APPLY;
    else env.CAREERS_LINK_APPLY = CAREERS_LINK_APPLY;
  });

  test.each([
    ['development', '', false],
    ['development', 'false', false],
    ['production', 'true', false],
    ['development', 'true', true],
  ])(
    'NODE_ENV=%s CAREERS_LINK_APPLY=%p shows the one-link form: %p',
    async (nodeEnv, flag, shown) => {
      env.NODE_ENV = nodeEnv;
      env.CAREERS_LINK_APPLY = flag;
      const page = await CareersRoute();
      expect(Boolean(page.props.linkApply)).toBe(shown);
    },
  );

  test.each([0, 1, 2, 3, 4, 5])(
    'without the form, Apply button %i of 6 opens the application modal',
    (index) => {
      const host = mount(<CareersPage />);
      const applyButtons = [...host.querySelectorAll('button')].filter(
        (b) => b.textContent === 'Apply',
      );
      expect(applyButtons).toHaveLength(6);
      expect(host.querySelector('#work-link')).toBeNull();
      expect(document.querySelector('#apply-email')).toBeNull();
      act(() => applyButtons[index].click());
      expect(document.querySelector('#apply-email')).not.toBeNull();
    },
  );

  test('with the form, it is the only field and Apply buttons move focus to it', () => {
    const host = mount(<CareersPage linkApply={<LinkApply />} />);
    expect(host.querySelectorAll('input, textarea, select')).toHaveLength(1);
    const boardApply = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Apply' && !b.closest('form'),
    );
    act(() => boardApply?.click());
    expect(document.activeElement?.id).toBe('work-link');
    expect(document.querySelector('#apply-email')).toBeNull();
    expect(host.textContent).toContain('marko@kortix.com');
  });
});

test.each([
  ['https://example.com/work', 'https://example.com/work'],
  ['  https://example.com/work  ', 'https://example.com/work'],
  ['http://example.com/work', null],
  ['example.com/work', null],
  ['Ada Example', null],
  ['https://localhost/work', null],
  ['https://user:secret@example.com/work', null],
  ['javascript:alert(1)', null],
])('publicWorkLink(%p) is %p', (value, expected) => {
  expect(publicWorkLink(value)).toBe(expected);
});

describe('LinkApply', () => {
  test('an empty field cannot be submitted and an invalid one explains why', async () => {
    const host = mount(<LinkApply />);
    expect(submitButton(host).disabled).toBe(true);
    // No name: a native submit before hydration cannot put the link in the address bar.
    expect(field(host).hasAttribute('name')).toBe(false);
    type(host, 'Ada Example');
    expect(submitButton(host).disabled).toBe(false);
    await submit(host);
    expect(field(host).getAttribute('aria-invalid')).toBe('true');
    expect(find(host, '[role="alert"]').id).toBe(
      field(host).getAttribute('aria-describedby') ?? '',
    );
    expect(document.activeElement?.id).toBe('work-link');
    expect(field(host).value).toBe('Ada Example');
  });

  test('a sample link shows a pending state, then a sourced summary that claims no application', async () => {
    const host = mount(<LinkApply />);
    type(host, SAMPLE_LINKS[0].href);
    await submit(host);
    expect(submitButton(host).disabled).toBe(true);
    expect(field(host).readOnly).toBe(true);
    expect(find(host, '[role="status"]').textContent).toBe('Preparing summary…');
    await settle();
    expect(document.activeElement?.textContent).toBe('Harbor Notes');
    const facts = [...host.querySelectorAll('section li')];
    expect(facts).toHaveLength(3);
    for (const fact of facts) expect(fact.textContent).toContain('From ');
    expect(host.textContent).toContain('No application was sent.');
    type(host, 'https://example.com/other');
    expect(host.querySelector('section')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('a failure keeps the link and shows no summary, and a retry succeeds', async () => {
    const host = mount(<LinkApply />);
    type(host, SAMPLE_LINKS[1].href);
    await submit(host);
    await settle();
    expect(find(host, '[role="alert"]').textContent).toContain('Nothing was sent');
    expect(host.querySelector('section')).toBeNull();
    expect(field(host).value).toBe(SAMPLE_LINKS[1].href);
    expect(submitButton(host).textContent).toBe('Try again');
    expect(document.activeElement?.id).toBe('work-link');
    await submit(host);
    await settle();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(find(host, 'section h2').textContent).toBe('Harbor Notes');
  });

  test('a link outside the samples never gets a summary', async () => {
    const host = mount(<LinkApply />);
    type(host, 'https://example.org/portfolio');
    await submit(host);
    await settle();
    expect(host.querySelector('section')).toBeNull();
    expect(field(host).value).toBe('https://example.org/portfolio');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
