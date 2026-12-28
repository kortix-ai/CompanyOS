import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';

/**
 * A `<video>` picks its `<source>` once, when it loads. The hero therefore has
 * to put a NEW element on the page whenever the theme it must show changes, and
 * keep the element when it does not: the server-rendered one starts loading
 * during HTML parsing, and replacing it at hydration restarts that download.
 *
 * These render the real component under the real next-themes provider. The only
 * fake is `matchMedia`, which stands for the OS.
 */

const win = new Window({ url: 'http://localhost/' });
const os = { dark: false, reducedMotion: false, phone: false };
type Change = () => void;
const listeners = new Map<string, Set<Change>>();

function mediaMatches(query: string): boolean {
  return query.split(' and ').every((condition) => {
    switch (condition) {
      case 'all':
        return true;
      case 'not all':
        return false;
      case '(prefers-color-scheme: dark)':
        return os.dark;
      case '(prefers-reduced-motion: reduce)':
        return os.reducedMotion;
      case '(max-width: 480px)':
        return os.phone;
      case '(min-width: 1024px)':
        return !os.phone;
      case '(min-resolution: 2dppx)':
        return false;
      default:
        throw new Error(`unexpected media condition: ${condition}`);
    }
  });
}

function matchMedia(query: string) {
  const subscribed = listeners.get(query) ?? new Set<Change>();
  listeners.set(query, subscribed);
  const add = (listener: Change) => subscribed.add(listener);
  const remove = (listener: Change) => subscribed.delete(listener);
  return {
    get matches() {
      return mediaMatches(query);
    },
    addEventListener: (_type: 'change', listener: Change) => add(listener),
    removeEventListener: (_type: 'change', listener: Change) => remove(listener),
    // next-themes subscribes through the legacy pair.
    addListener: add,
    removeListener: remove,
  };
}

Object.defineProperty(win, 'matchMedia', { value: matchMedia });
const originals = ['window', 'document', 'localStorage', 'IS_REACT_ACT_ENVIRONMENT'].map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);

function installWindow() {
  Object.defineProperties(globalThis, {
    window: { value: win, configurable: true },
    document: { value: win.document, configurable: true },
    localStorage: { value: win.localStorage, configurable: true },
    IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
  });
}

function restoreGlobals() {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
}

// next-themes reads `window` once, at import, to tell a browser from a server.
installWindow();
const { ThemeProvider, useTheme } = await import('next-themes');
const { HeroSurfaces } = await import('./hero-surfaces');

let setTheme: (theme: string) => void = () => {};
function ThemeControl() {
  setTheme = useTheme().setTheme;
  return null;
}
const page = (
  <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
    <ThemeControl />
    <HeroSurfaces />
  </ThemeProvider>
);

/**
 * One server document for every visitor. The provider needs a `window` in this
 * process, so this one renders as a light desktop. `hero-solutions.test.tsx`
 * renders the hero with no `window` at all.
 */
const serverHtml = renderToString(page);
restoreGlobals();

let host: HTMLElement;
let root: Root | undefined;
/** The file each `<video>` element took when it appeared, as a browser would. */
let selected = new WeakMap<Element, string>();

const video = () => host.querySelector('video');

/** The file the current `<video>` plays. It never changes for one element. */
function playing(): string | null {
  const element = video();
  if (!element) return null;
  const known = selected.get(element);
  if (known) return known;
  const source = [...element.querySelectorAll('source')].find((candidate) =>
    mediaMatches(candidate.getAttribute('media') ?? 'all'),
  );
  const file = source?.getAttribute('src') ?? 'no source matched';
  selected.set(element, file);
  return file;
}

/** The poster `<picture>` resolves live, unlike a `<video>`. */
function poster(): string | null | undefined {
  const source = [...host.querySelectorAll('picture source')].find((candidate) =>
    mediaMatches(candidate.getAttribute('media') ?? 'all'),
  );
  return (
    source?.getAttribute('srcset') ?? host.querySelector('picture img')?.getAttribute('src')
  );
}

async function setOs(change: Partial<typeof os>) {
  await act(async () => {
    const before = [...listeners.keys()].map((query) => [query, mediaMatches(query)] as const);
    Object.assign(os, change);
    for (const [query, matched] of before) {
      if (mediaMatches(query) === matched) continue;
      for (const listener of [...(listeners.get(query) ?? [])]) listener();
    }
  });
  playing();
}

async function chooseTheme(theme: 'light' | 'dark' | 'system') {
  await act(async () => setTheme(theme));
  playing();
}

async function mount() {
  await act(async () => {
    root = createRoot(host);
    root.render(page);
  });
  playing();
}

const LIGHT = '/media/showcase/kortix-showcase-1920.mp4';
const DARK = '/media/showcase/kortix-showcase-dark-1920.mp4';

beforeEach(() => {
  Object.assign(os, { dark: false, reducedMotion: false, phone: false });
  listeners.clear();
  selected = new WeakMap();
  installWindow();
  win.localStorage.clear();
  win.location.hash = '';
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  restoreGlobals();
});

describe('the web walkthrough video', () => {
  for (const [scheme, phone, file] of [
    ['light', false, LIGHT],
    ['dark', false, DARK],
    ['light', true, '/media/showcase/kortix-showcase-1280.mp4'],
    ['dark', true, '/media/showcase/kortix-showcase-dark-1280.mp4'],
  ] as const) {
    test(`the server HTML plays the ${scheme} file on a ${phone ? 'phone' : 'desktop'} and hydration keeps the element`, async () => {
      Object.assign(os, { dark: scheme === 'dark', phone });
      host.innerHTML = serverHtml;
      const served = video();
      expect(served).not.toBeNull();
      expect(playing()).toBe(file);

      const recovered: unknown[] = [];
      await act(async () => {
        root = hydrateRoot(host, page, { onRecoverableError: (error) => recovered.push(error) });
      });
      expect(recovered).toEqual([]);
      expect(video()).toBe(served);

      // The element still follows the OS after hydration.
      await setOs({ dark: scheme !== 'dark' });
      expect(video()).not.toBe(served);
      expect(playing()).toBe(file.includes('-dark-') ? file.replace('-dark-', '-') : file.replace('showcase-1', 'showcase-dark-1'));
    });
  }

  test('a stored theme opposite to the OS replaces the server element after hydration', async () => {
    win.localStorage.setItem('theme', 'dark');
    host.innerHTML = serverHtml;
    const served = video();
    expect(playing()).toBe(LIGHT);
    await act(async () => {
      root = hydrateRoot(host, page);
    });
    expect(video()).not.toBe(served);
    expect(playing()).toBe(DARK);
    expect(poster()).toBe('/media/showcase/kortix-showcase-dark-poster.jpg');
  });

  test('follows the OS from light to dark and back, with a new element each time', async () => {
    await mount();
    const elements = [video()];
    expect(playing()).toBe(LIGHT);
    await setOs({ dark: true });
    elements.push(video());
    expect(playing()).toBe(DARK);
    await setOs({ dark: false });
    elements.push(video());
    expect(playing()).toBe(LIGHT);
    expect(new Set(elements).size).toBe(3);
  });

  for (const [chosen, osDark, chosenFile, osFile] of [
    ['dark', false, DARK, LIGHT],
    ['light', true, LIGHT, DARK],
  ] as const) {
    test(`an explicit ${chosen} theme beats the OS, survives an OS flip, and returns to the system theme`, async () => {
      os.dark = osDark;
      await mount();
      const system = video();
      expect(playing()).toBe(osFile);

      await chooseTheme(chosen);
      const overridden = video();
      expect(overridden).not.toBe(system);
      expect(playing()).toBe(chosenFile);

      // The OS now agrees with the choice: the file stays, the sources are the
      // OS-keyed pair again, on a new element.
      await setOs({ dark: !osDark });
      const agreed = video();
      expect(agreed).not.toBe(overridden);
      expect(playing()).toBe(chosenFile);
      expect(agreed?.querySelectorAll('source')).toHaveLength(6);

      await setOs({ dark: osDark });
      expect(video()).not.toBe(agreed);
      expect(playing()).toBe(chosenFile);

      await chooseTheme('system');
      expect(playing()).toBe(osFile);
    });
  }

  test('choosing the theme the OS already shows keeps the element', async () => {
    await mount();
    const system = video();
    await chooseTheme('light');
    expect(video()).toBe(system);
  });

  test('reduced motion removes the video, and turning it off plays the current theme', async () => {
    os.reducedMotion = true;
    await mount();
    expect(video()).toBeNull();
    await setOs({ dark: true });
    expect(video()).toBeNull();
    expect(poster()).toBe('/media/showcase/kortix-showcase-dark-poster.jpg');
    await setOs({ reducedMotion: false });
    expect(playing()).toBe(DARK);
  });
});

test('the CLI recording is replaced when the theme changes', async () => {
  win.location.hash = '#cli';
  await mount();
  const light = video();
  expect(playing()).toBe('/media/cli/kortix-cli-1920.webm');
  await chooseTheme('dark');
  expect(video()).not.toBe(light);
  expect(playing()).toBe('/media/cli/kortix-cli-dark-1920.webm');
  await chooseTheme('system');
  expect(playing()).toBe('/media/cli/kortix-cli-1920.webm');
});
