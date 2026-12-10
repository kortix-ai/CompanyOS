import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { askContext, askScope, EXCERPT_MAX } from './deck-ask-model';
import { parseDeck } from './deck-model';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const HTML = `<!doctype html><html data-kortix-deck="1"><head><title>T</title>
<style id="deck-theme">.ts-title{font:600 96px/1 x}</style></head><body>
<section class="slide" data-slide="s1aaaaa"><p data-el="e0aaaaa">One</p></section>
<section class="slide" data-slide="s2bbbbb"><p data-el="e9bbbbb">Two</p></section>
<section class="slide" data-slide="s3ccccc">
  <h1 class="ts-title" data-el="e1ccccc">  Retention   will
  carry growth </h1>
  <img data-el="e2ccccc" src="assets/a.png" alt="Chart">
  <p data-el="e3ccccc">${'word '.repeat(80)}</p>
</section></body></html>`;

describe('askScope', () => {
  const deck = () => parseDeck(HTML);

  test('one element: slide number and the element name (text style, else kind)', () => {
    expect(askScope(deck(), { slideId: 's3ccccc', elementIds: ['e1ccccc'] })).toEqual({
      kind: 'elements',
      slideId: 's3ccccc',
      slideNumber: 3,
      elements: [{ id: 'e1ccccc', kind: 'text', style: 'Title', excerpt: 'Retention will carry growth' }],
    });
    const img = askScope(deck(), { slideId: 's3ccccc', elementIds: ['e2ccccc'] });
    expect(img.kind === 'elements' && img.elements[0]).toEqual({ id: 'e2ccccc', kind: 'image', style: null, excerpt: 'Chart' });
  });

  test('several elements; unknown ids are dropped', () => {
    const s = askScope(deck(), { slideId: 's3ccccc', elementIds: ['e1ccccc', 'e2ccccc', 'nope'] });
    expect(s.kind).toBe('elements');
    expect(s.kind === 'elements' && s.elements.map((e) => e.id)).toEqual(['e1ccccc', 'e2ccccc']);
  });

  test('a slide with nothing selected; an unknown slide is the whole deck', () => {
    expect(askScope(deck(), { slideId: 's2bbbbb', elementIds: [] })).toEqual({ kind: 'slide', slideId: 's2bbbbb', slideNumber: 2 });
    expect(askScope(deck(), { slideId: 'gone', elementIds: [] })).toEqual({ kind: 'deck' });
    expect(askScope(deck(), { slideId: null, elementIds: [] })).toEqual({ kind: 'deck' });
  });

  test('excerpts are at most EXCERPT_MAX characters', () => {
    const s = askScope(deck(), { slideId: 's3ccccc', elementIds: ['e3ccccc'] });
    const ex = s.kind === 'elements' ? s.elements[0].excerpt : '';
    expect(ex.length).toBeLessThanOrEqual(EXCERPT_MAX);
    expect(ex.endsWith('…')).toBe(true);
  });
});

describe('askContext', () => {
  test('elements: ids, kinds, excerpts, the rule and the marker', () => {
    const scope = askScope(parseDeck(HTML), { slideId: 's3ccccc', elementIds: ['e1ccccc', 'e2ccccc'] });
    const text = askContext({ text: 'Make the title say Hello', artifactId: 'a-1', entry: 'index.html', scope, marker: 'kortix-ask:7' });
    expect(text.startsWith('Make the title say Hello\n\n')).toBe(true);
    expect(text).toContain('artifact: a-1');
    expect(text).toContain('entry: index.html');
    expect(text).toContain('scope: elements');
    expect(text).toContain('slide: s3ccccc (slide 3)');
    expect(text).toContain('- e1ccccc (text): "Retention will carry growth"');
    expect(text).toContain('- e2ccccc (image): "Chart"');
    expect(text).toContain('Edit only these elements in index.html');
    expect(text).toContain('data-slide');
    expect(text).toContain('<template data-comments>');
    expect(text).toContain('kortix-slides');
    expect(text.trim().endsWith('kortix-ask:7')).toBe(true);
  });

  test('slide and deck scopes say what may change', () => {
    const slide = askContext({ text: 'x', artifactId: 'a', entry: 'index.html', scope: { kind: 'slide', slideId: 's2bbbbb', slideNumber: 2 }, marker: 'm' });
    expect(slide).toContain('scope: slide');
    expect(slide).toContain('Edit only slide s2bbbbb');
    const deck = askContext({ text: 'x', artifactId: 'a', entry: 'index.html', scope: { kind: 'deck' }, marker: 'm' });
    expect(deck).toContain('scope: deck');
    expect(deck).not.toContain('slide:');
  });

  test('quotes in an excerpt cannot break the line', () => {
    const scope = { kind: 'elements' as const, slideId: 's', slideNumber: 1, elements: [{ id: 'e', kind: 'text' as const, style: null, excerpt: 'say "hi"\nnow' }] };
    expect(askContext({ text: 'x', artifactId: 'a', entry: 'index.html', scope, marker: 'm' })).toContain('- e (text): "say \\"hi\\" now"');
  });
});
