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

  test('each change names its kind: notes and nudges are typing, everything else structural', () => {
    const kinds: string[] = [];
    const html = normalizeDeck(deckOf(3));
    const store = createDeckStore({ html, onChange: (_h, kind) => kinds.push(kind) });
    store.getState().addSlide();
    store.getState().setNotes('slide0aa', 'hello');
    store.getState().selectElements(['el1aaaa']);
    store.getState().setElementBoxes(
      [{ id: 'el1aaaa', box: { x: 10, y: 10, w: 100, h: 50, rotate: 0 } }],
      'nudge:el1aaaa',
    );
    store.getState().undo();
    store.getState().redo();
    expect(kinds).toEqual(['structural', 'typing', 'typing', 'structural', 'structural']);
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

describe('slide management', () => {
  const ids = (store: ReturnType<typeof setup>['store']) =>
    store.getState().slides.map((s) => s.id);

  test('moveSlides drops a block at a gap as one undo step and one save, keeping the view', () => {
    const { store, saved } = setup(5);
    store.getState().goTo('slide1aa');
    store.getState().selectSlides(['slide1aa', 'slide3aa']);
    store.getState().moveSlides(['slide3aa', 'slide1aa'], 0);
    expect(ids(store)).toEqual(['slide1aa', 'slide3aa', 'slide0aa', 'slide2aa', 'slide4aa']);
    expect(saved).toHaveLength(1);
    expect(store.getState().currentSlideId).toBe('slide1aa');
    expect(store.getState().selection.slides).toEqual(['slide1aa', 'slide3aa']);
    store.getState().undo();
    expect(ids(store)).toEqual(['slide0aa', 'slide1aa', 'slide2aa', 'slide3aa', 'slide4aa']);
  });

  test('moveSlides to its own place changes nothing', () => {
    const { store, saved } = setup(3);
    store.getState().moveSlides(['slide1aa'], 2);
    expect(saved).toHaveLength(0);
    expect(store.getState().canUndo).toBe(false);
  });

  test('stepSlides moves the slides one place and stops at the end', () => {
    const { store, saved } = setup(3);
    store.getState().stepSlides(['slide1aa'], -1);
    expect(ids(store)).toEqual(['slide1aa', 'slide0aa', 'slide2aa']);
    store.getState().stepSlides(['slide1aa'], -1);
    expect(saved).toHaveLength(1);
  });

  test('duplicateSlides puts the copies after the last one, selected, as one step', () => {
    const { store, saved } = setup(3);
    store.getState().duplicateSlides(['slide0aa', 'slide1aa']);
    const s = store.getState();
    expect(s.slides).toHaveLength(5);
    expect(s.slides.slice(0, 2).map((x) => x.id)).toEqual(['slide0aa', 'slide1aa']);
    expect(s.slides[4].id).toBe('slide2aa');
    expect(s.slideHtml[s.slides[2].id]).toContain('>S0</h1>');
    expect(s.currentSlideId).toBe(s.slides[2].id);
    expect(s.selection.slides).toEqual([s.slides[2].id, s.slides[3].id]);
    expect(saved).toHaveLength(1);
  });

  test('skipSlides skips all, or shows all when every one is skipped, in one step', () => {
    const { store, saved } = setup(3);
    store.getState().skipSlides(['slide0aa', 'slide2aa'], true);
    expect(store.getState().slides.map((s) => s.skip)).toEqual([true, false, true]);
    store.getState().skipSlides(['slide0aa', 'slide2aa'], false);
    expect(store.getState().slides.map((s) => s.skip)).toEqual([false, false, false]);
    expect(saved).toHaveLength(2);
  });

  test('setThumbnail marks and clears the cover', () => {
    const { store } = setup(3);
    store.getState().setThumbnail('slide2aa');
    expect(store.getState().deck.thumbnailId).toBe('slide2aa');
    store.getState().setThumbnail(null);
    expect(store.getState().deck.thumbnailId).toBeNull();
  });

  test('pasteSlides inserts after a slide and selects what it pasted', () => {
    const { store } = setup(2);
    const one = '<section class="slide"><h1 data-el="pppppp1">P1</h1></section>';
    const two = '<section class="slide"><h1 data-el="pppppp2">P2</h1></section>';
    store.getState().pasteSlides([one, two], 'slide0aa');
    const s = store.getState();
    expect(s.slides).toHaveLength(4);
    expect(s.slides[3].id).toBe('slide1aa');
    expect(s.currentSlideId).toBe(s.slides[1].id);
    expect(s.selection.slides).toEqual([s.slides[1].id, s.slides[2].id]);
  });

  test('the layout dialog opens with the slide to insert after', () => {
    const { store } = setup(2);
    expect(store.getState().layoutDialog).toBeNull();
    store.getState().openLayoutDialog('slide0aa');
    expect(store.getState().layoutDialog).toEqual({ afterId: 'slide0aa' });
    store.getState().closeLayoutDialog();
    expect(store.getState().layoutDialog).toBeNull();
  });

  test('a read-only deck refuses every slide edit', () => {
    const { store, saved } = setup(3, { editable: false });
    store.getState().moveSlides(['slide2aa'], 0);
    store.getState().duplicateSlides(['slide0aa']);
    store.getState().pasteSlides(['<section class="slide"></section>'], null);
    store.getState().openLayoutDialog(null);
    expect(saved).toHaveLength(0);
    expect(store.getState().layoutDialog).toBeNull();
  });
});

describe('element selection and element actions', () => {
  test('undo and redo do nothing while a stage gesture is active', () => {
    const { store } = setup();
    const s = () => store.getState();
    s().removeElements(['el0aaaa']);
    const after = s().html;
    s().setGesture(true);
    s().undo();
    expect(s().html).toBe(after);
    s().setGesture(false);
    s().undo();
    expect(s().html).not.toBe(after);
  });

  test('selectElements, setHover and startTextEdit keep their state; goTo clears them', () => {
    const { store } = setup();
    const s = () => store.getState();
    s().selectElements(['el0aaaa', 'nope000']);
    expect(s().selection.elements).toEqual(['el0aaaa']);
    s().setHover('el0aaaa');
    expect(s().hoverId).toBe('el0aaaa');
    s().startTextEdit('el0aaaa');
    expect(s().editingId).toBe('el0aaaa');
    s().goTo('slide1aa');
    expect(s().selection.elements).toEqual([]);
    expect(s().hoverId).toBeNull();
    expect(s().editingId).toBeNull();
  });

  test('startTextEdit records where the caret goes and selects the element', () => {
    const { store } = setup();
    const s = () => store.getState();
    s().startTextEdit('el0aaaa', { x: 10, y: 20 });
    expect(s().editingId).toBe('el0aaaa');
    expect(s().editCaret).toEqual({ x: 10, y: 20 });
    expect(s().selection.elements).toEqual(['el0aaaa']);
    s().stopTextEdit();
    s().startTextEdit('el0aaaa');
    expect(s().editCaret).toBe('end');
    s().startTextEdit('nope000');
    expect(s().editingId).toBe('el0aaaa');
  });

  test('requestAsk records the slide and elements and keeps the selection', () => {
    const { store } = setup();
    store.getState().selectElements(['el0aaaa']);
    store.getState().requestAsk({ slideId: 'slide0aa', elementIds: ['el0aaaa'] });
    const s = store.getState();
    expect(s.ask).toEqual({ count: 1, slideId: 'slide0aa', elementIds: ['el0aaaa'] });
    expect(s.selection.elements).toEqual(['el0aaaa']);
  });

  test('setElementBoxes commits one undo step per coalesce key and stays on the slide', () => {
    const { store, saved, tick } = setup();
    const s = () => store.getState();
    s().goTo('slide1aa');
    s().selectElements(['el1aaaa']);
    s().setElementBoxes(
      [{ id: 'el1aaaa', box: { x: 1, y: 2, w: 3, h: 4, rotate: 0 } }],
      'box:el1aaaa',
    );
    tick(100);
    s().setElementBoxes(
      [{ id: 'el1aaaa', box: { x: 5, y: 2, w: 3, h: 4, rotate: 0 } }],
      'box:el1aaaa',
    );
    expect(saved).toHaveLength(2);
    expect(s().currentSlideId).toBe('slide1aa');
    expect(s().selection.elements).toEqual(['el1aaaa']);
    expect(s().html).toContain('left:5px');
    s().undo();
    expect(s().html).not.toContain('position:absolute');
  });

  test('duplicate, delete, group, ungroup and paste select their result', () => {
    const { store } = setup();
    const s = () => store.getState();
    s().duplicateElements(['el0aaaa'], 16);
    const copy = s().selection.elements[0];
    expect(copy).not.toBe('el0aaaa');
    s().groupElements(['el0aaaa', copy]);
    const g = s().selection.elements[0];
    expect(s().deck.element(g)?.getAttribute('data-kind')).toBe('group');
    s().ungroupElements([g]);
    expect(s().selection.elements).toEqual(['el0aaaa', copy]);
    s().reorderElements(['el0aaaa'], 'front');
    expect(s().selection.elements).toEqual(['el0aaaa', copy]);
    s().removeElements([copy]);
    expect(s().selection.elements).toEqual(['el0aaaa']);
    expect(s().deck.element(copy)).toBeNull();
    s().pasteElements(['<p data-el="el0aaaa">Pasted</p>'], 0);
    expect(s().selection.elements).toHaveLength(1);
    expect(s().selection.elements[0]).not.toBe('el0aaaa');
  });
});

describe('insert and comment placement', () => {
  test('insertElements adds to the current slide, selects the new element, saves at once', () => {
    const { store, saved } = setup();
    const s = () => store.getState();
    s().goTo('slide1aa');
    const ids = s().insertElements('<p class="ts-body" style="position:absolute;left:0px;top:0px;width:10px;height:10px">x</p>');
    expect(ids).toHaveLength(1);
    expect(s().selection.elements).toEqual(ids);
    expect(s().deck.element(ids[0])!.closest('section')!.getAttribute('data-slide')).toBe('slide1aa');
    expect(s().currentSlideId).toBe('slide1aa');
    expect(saved).toHaveLength(1);
    s().undo();
    expect(s().deck.element(ids[0])).toBeNull();
  });
  test('insertElements with an edit caret starts editing the new text', () => {
    const { store } = setup();
    const ids = store.getState().insertElements('<p class="ts-body">x</p>', { edit: 'all' });
    expect(store.getState().editingId).toBe(ids[0]);
    expect(store.getState().editCaret).toBe('all');
  });
  test('insertElements on a read-only deck does nothing', () => {
    const { store } = setup(3, { editable: false });
    expect(store.getState().insertElements('<p>x</p>')).toEqual([]);
  });
  test('comment mode: placeComment records the point on the current slide and ends the mode', () => {
    const { store } = setup();
    const s = () => store.getState();
    s().setCommentMode(true);
    expect(s().commentMode).toBe(true);
    s().placeComment({ x: 100, y: 200 });
    expect(s().commentMode).toBe(false);
    expect(s().comment).toEqual({ count: 1, slideId: 'slide0aa', x: 100, y: 200 });
    s().goTo('slide1aa');
    s().setCommentMode(true);
    s().goTo('slide2aa');
    expect(s().commentMode).toBe(false);
  });
});
