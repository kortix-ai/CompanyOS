import { describe, expect, test } from 'bun:test';

import { deckOwnsFocus } from './use-deck-keys';

/** A node that contains itself and the nodes listed. */
const box = (...inside: object[]) => {
  const self = { contains: (n: unknown): boolean => n === self || inside.includes(n as object) };
  return self;
};

describe('deckOwnsFocus', () => {
  const body = {};
  const inRoot = {};
  const inHeader = {};
  const inChat = {};
  const root = box(inRoot);
  const header = box(inHeader);
  const at = (focused: object | null, lastInside = false) =>
    deckOwnsFocus({
      focused: focused as Element | null,
      body: body as HTMLElement,
      root: root as unknown as HTMLElement,
      header: header as unknown as HTMLElement,
      lastInside,
    });

  test('focus inside the editor root or its header controls belongs to the deck', () => {
    expect(at(inRoot)).toBe(true);
    expect(at(root)).toBe(true);
    expect(at(inHeader)).toBe(true);
  });

  test('focus elsewhere (the chat beside the deck) does not', () => {
    expect(at(inChat)).toBe(false);
    expect(at(inChat, true)).toBe(false);
    expect(at(null, true)).toBe(false);
  });

  test('the body counts only when the last focus before it was inside the deck', () => {
    expect(at(body, true)).toBe(true);
    expect(at(body, false)).toBe(false);
  });

  test('without a header slot, only the root counts', () => {
    expect(
      deckOwnsFocus({
        focused: inHeader as Element,
        body: body as HTMLElement,
        root: root as unknown as HTMLElement,
        header: null,
        lastInside: true,
      }),
    ).toBe(false);
  });
});
