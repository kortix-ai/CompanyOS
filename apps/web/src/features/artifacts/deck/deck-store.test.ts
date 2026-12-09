import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { createHistory } from './deck-history';
import { createDeckStore, normalizeDeck, NOTES_MAX, NOTES_MIN } from './deck-store';
import { BLANK_DECK } from './deck-template';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', {
    value: win.DOMParser,
    configurable: true,
    writable: true,
  });
});

const deckOf = (n: number) => {
  const slides = Array.from(
    { length: n },
    (_, i) =>
      `<section class="slide" data-slide="slide${i}aa"><h1 class="ts-title" data-el="el${i}aaaa">S${i}</h1></section>`,
  ).join('\n');
  return `<!doctype html>\n<html data-kortix-deck="1"><head><style id="deck-theme">.slide{width:1920px}</style></head><body>\n${slides}\n</body></html>`;
};

function setup(n = 3, opts: { slideId?: string; editable?: boolean } = {}) {
  let clock = 0;
  const saved: string[] = [];
  const html = normalizeDeck(deckOf(n));
  const store = createDeckStore({
    html,
    history: createHistory(html, { now: () => clock }),
    onChange: (h) => saved.push(h),
    ...opts,
  });
  return { store, saved, tick: (ms: number) => (clock += ms) };
}

describe('createDeckStore', () => {
  test('opens on the first slide, or on the deep-linked one', () => {
    expect(setup().store.getState().currentSlideId).toBe('slide0aa');
    expect(setup(3, { slideId: 'slide2aa' }).store.getState().currentSlideId).toBe('slide2aa');
    expect(setup(3, { slideId: 'nope0000' }).store.getState().currentSlideId).toBe('slide0aa');
  });

  test('derives slides, per-slide HTML and head CSS', () => {
    const s = setup().store.getState();
    expect(s.slides.map((x) => x.id)).toEqual(['slide0aa', 'slide1aa', 'slide2aa']);
    expect(s.slideHtml.slide1aa).toContain('>S1</h1>');
    expect(s.headCss).toContain('.slide{width:1920px}');
  });

  test('addSlide inserts a title-body slide after the current one, selects it and saves', () => {
    const { store, saved } = setup();
    store.getState().goTo('slide1aa');
    store.getState().addSlide();
    const s = store.getState();
    expect(s.slides).toHaveLength(4);
    expect(s.slides[2].layout).toBe('title-body');
    expect(s.currentSlideId).toBe(s.slides[2].id);
    expect(saved).toHaveLength(1);
    expect(s.canUndo).toBe(true);
  });

  test('undo and redo restore the HTML and save it', () => {
    const { store, saved } = setup();
    const before = store.getState().html;
    store.getState().addSlide();
    store.getState().undo();
    expect(store.getState().html).toBe(before);
    expect(store.getState().slides).toHaveLength(3);
    expect(store.getState().canRedo).toBe(true);
    store.getState().redo();
    expect(store.getState().slides).toHaveLength(4);
    expect(saved).toHaveLength(3);
  });

  test('deleting the current slide shows the one at its place; the last slide is never deleted', () => {
    const { store } = setup(2);
    store.getState().goTo('slide1aa');
    expect(store.getState().deleteSlides(['slide1aa'])).toBe(true);
    expect(store.getState().currentSlideId).toBe('slide0aa');
    expect(store.getState().deleteSlides(['slide0aa'])).toBe(false);
    expect(store.getState().slides).toHaveLength(1);
  });

  test('notes typing coalesces into one undo step', () => {
    const { store, tick } = setup();
    const before = store.getState().html;
    store.getState().setNotes('slide0aa', 'H');
    tick(100);
    store.getState().setNotes('slide0aa', 'Hi');
    tick(100);
    store.getState().setNotes('slide0aa', 'Hi there');
    expect(store.getState().slides[0].notes).toBe('Hi there');
    store.getState().undo();
    expect(store.getState().html).toBe(before);
  });

  test('a notes edit leaves the stage and thumbnail key of the slide unchanged', () => {
    const { store } = setup();
    const before = store.getState().slideHtml.slide0aa;
    expect(before).not.toContain('notes');
    store.getState().setNotes('slide0aa', 'Say hello');
    expect(store.getState().slides[0].notes).toBe('Say hello');
    expect(store.getState().html).toContain('Say hello');
    expect(store.getState().slideHtml.slide0aa).toBe(before);
    store.getState().setNotes('slide0aa', '');
    expect(store.getState().slideHtml.slide0aa).toBe(before);
  });

  test('an external reload is one undo step and does not save', () => {
    const { store, saved } = setup();
    const before = store.getState().html;
    store.getState().loadExternal(normalizeDeck(deckOf(5)));
    expect(store.getState().slides).toHaveLength(5);
    expect(saved).toHaveLength(0);
    store.getState().undo();
    expect(store.getState().html).toBe(before);
  });

  test('a read-only store refuses edits but navigates', () => {
    const { store, saved } = setup(3, { editable: false });
    store.getState().addSlide();
    expect(store.getState().slides).toHaveLength(3);
    store.getState().step(1);
    expect(store.getState().currentSlideId).toBe('slide1aa');
    store.getState().step(10);
    expect(store.getState().currentSlideId).toBe('slide2aa');
    store.getState().step(-10);
    expect(store.getState().currentSlideId).toBe('slide0aa');
    expect(saved).toHaveLength(0);
  });

  test('zoom steps from the scale on screen and clamps notes height', () => {
    const { store } = setup();
    store.getState().setFitScale(0.42);
    store.getState().zoomIn();
    expect(store.getState().zoom).toBe(0.5);
    store.getState().zoomOut();
    expect(store.getState().zoom).toBe(0.25);
    store.getState().setZoom('fit');
    expect(store.getState().zoom).toBe('fit');
    store.getState().setNotesHeight(10);
    expect(store.getState().notesHeight).toBe(NOTES_MIN);
    store.getState().setNotesHeight(9999);
    expect(store.getState().notesHeight).toBe(NOTES_MAX);
  });

  test('a duplicate drops the rail selection, so Delete removes the copy on screen', () => {
    const { store } = setup(2);
    store.getState().selectSlides(['slide0aa']);
    store.getState().duplicateSlide('slide0aa');
    const copy = store.getState().currentSlideId!;
    expect(store.getState().selection.slides).toEqual([]);
    store.getState().deleteSlides([copy]);
    expect(store.getState().slides.map((s) => s.id)).toEqual(['slide0aa', 'slide1aa']);
  });

  test('duplicate, skip and requestPresent', () => {
    const { store } = setup(1);
    store.getState().duplicateSlide();
    expect(store.getState().slides).toHaveLength(2);
    const copy = store.getState().currentSlideId!;
    store.getState().setSkip(copy, true);
    expect(store.getState().slides[1].skip).toBe(true);
    store.getState().requestPresent(true);
    expect(store.getState().present).toEqual({ count: 1, withNotes: true });
  });

  test('a blank deck normalizes to the same slide ids', () => {
    const html = normalizeDeck(BLANK_DECK('Untitled deck'));
    expect(normalizeDeck(html)).toBe(html);
  });
});
