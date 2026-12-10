import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { readComments, writeComments, type DeckComment } from './deck-comments-model';
import { mergeAgentEdit, restoreElements } from './deck-merge';
import { parseDeck } from './deck-model';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const HEAD = `<head><meta charset="utf-8"><title>T</title><style id="deck-theme">.slide{width:1920px}</style></head>`;
const deck = (slides: string) => `<!doctype html>\n<html data-kortix-deck="1" lang="en">${HEAD}<body>${slides}</body></html>`;

const s1 = (title = 'Title', sub = 'Sub', extra = '') =>
  `<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">${title}</h1><p data-el="e2aaaaa">${sub}</p>${extra}<aside class="notes">n</aside></section>`;
const s2 = (body = 'Body') => `<section class="slide" data-slide="s2bbbbb"><p data-el="e3bbbbb">${body}</p></section>`;

const text = (html: string, id: string) => parseDeck(html).element(id)?.textContent ?? null;

describe('mergeAgentEdit', () => {
  test('nothing edited by the person: the agent text as it is', () => {
    const base = deck(s1() + s2());
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, base, theirs);
    expect(r.html).toBe(theirs);
    expect(r.conflicts).toEqual([]);
  });

  test('the person edited an element the agent did not touch: the person keeps it', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1('Title', 'My sub') + s2());
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
    expect(text(r.html, 'e2aaaaa')).toBe('My sub');
    expect(r.conflicts).toEqual([]);
  });

  test('both changed one element: the agent wins and the element is reported', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1('Mine') + s2('Mine too'));
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
    expect(text(r.html, 'e3bbbbb')).toBe('Mine too');
    expect(r.conflicts).toEqual(['e1aaaaa']);
  });

  test('both made the same change: no conflict', () => {
    const base = deck(s1() + s2());
    const same = deck(s1('Hello') + s2());
    expect(mergeAgentEdit(base, same, same).conflicts).toEqual([]);
  });

  test('an element the person added stays, after its previous sibling', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1('Title', 'Sub', '<p data-el="e9zzzzz">New</p>') + s2());
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    const slide = parseDeck(r.html).slide('s1aaaaa')!;
    expect([...slide.querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el'))).toEqual(['e1aaaaa', 'e2aaaaa', 'e9zzzzz']);
    expect(slide.lastElementChild!.localName).toBe('aside');
  });

  test('an element the person deleted goes, unless the agent changed it', () => {
    const base = deck(s1() + s2());
    const mine = deck(`<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">Title</h1><aside class="notes">n</aside></section>` + s2());
    expect(parseDeck(mergeAgentEdit(base, mine, deck(s1('Hello') + s2())).html).element('e2aaaaa')).toBeNull();
    const agentTouched = mergeAgentEdit(base, mine, deck(s1('Title', 'Agent sub') + s2()));
    expect(text(agentTouched.html, 'e2aaaaa')).toBe('Agent sub');
    expect(agentTouched.conflicts).toEqual(['e2aaaaa']);
  });

  test('a moved group keeps the person box while the agent edits a child', () => {
    const group = (style: string, a: string) =>
      `<section class="slide" data-slide="s1aaaaa"><div data-el="g1ggggg" style="${style}"><p data-el="c1ccccc">${a}</p><p data-el="c2ccccc">B</p></div></section>`;
    const base = deck(group('left:0px', 'A'));
    const mine = deck(group('left:50px', 'A'));
    const theirs = deck(group('left:0px', 'Agent A'));
    const r = mergeAgentEdit(base, mine, theirs);
    const g = parseDeck(r.html).element('g1ggggg')!;
    expect(g.getAttribute('style')).toBe('left:50px');
    expect(text(r.html, 'c1ccccc')).toBe('Agent A');
    expect(r.conflicts).toEqual([]);
  });

  test('a slide the person added stays after the slide before it', () => {
    const base = deck(s1() + s2());
    const added = `<section class="slide" data-slide="s9zzzzz"><p data-el="e8zzzzz">Added</p></section>`;
    const mine = deck(s1() + added + s2());
    const r = mergeAgentEdit(base, mine, deck(s1('Hello') + s2()));
    expect(parseDeck(r.html).slides().map((s) => s.id)).toEqual(['s1aaaaa', 's9zzzzz', 's2bbbbb']);
  });

  test('speaker notes the person typed stay when the agent left the slide', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1().replace('>n<', '>my notes<') + s2());
    const r = mergeAgentEdit(base, mine, deck(s1('Hello') + s2()));
    expect(parseDeck(r.html).slides()[0].notes).toBe('my notes');
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
  });

  test('comments added during the turn survive an agent write', () => {
    const c: DeckComment = {
      id: 'c1', slideId: 's1aaaaa', elId: null, x: 1, y: 2, author: 'A', authorId: 'u', text: 'hi',
      createdAt: '', resolved: false, replies: [],
    };
    const base = deck(s1() + s2());
    const mine = writeComments(base, [c]).html;
    const r = mergeAgentEdit(base, mine, deck(s1('Hello') + s2()));
    expect(readComments(r.html)).toEqual([c]);
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
  });
});

describe('restoreElements', () => {
  test('puts the person version of the named elements back', () => {
    const current = deck(s1('Hello', 'Agent') + s2());
    const mine = deck(s1('Mine', 'Mine sub') + s2());
    const r = restoreElements(current, mine, ['e1aaaaa']);
    expect(text(r.html, 'e1aaaaa')).toBe('Mine');
    expect(text(r.html, 'e2aaaaa')).toBe('Agent');
    expect(r.slides).toEqual(['s1aaaaa']);
  });

  test('an element missing from either side is skipped', () => {
    const current = deck(s1() + s2());
    expect(restoreElements(current, current, ['nope']).slides).toEqual([]);
  });
});
