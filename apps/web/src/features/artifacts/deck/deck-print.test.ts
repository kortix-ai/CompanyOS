import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { deckAssetPaths, deckPrintHtml, safeFileName } from './deck-print';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const DECK = `<!doctype html><html data-kortix-deck="1"><head><title>T</title>
<style id="deck-theme">.slide{width:1920px;height:1080px;background:url(assets/bg.png)}</style></head><body>
<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">One</h1><img data-el="e2aaaaa" src="assets/a1-photo.jpg" loading="lazy"><aside class="notes">First notes
line two</aside></section>
<section class="slide" data-slide="s2aaaaa" data-skip><h1 data-el="e3aaaaa">Skipped</h1><aside class="notes">Hidden</aside></section>
<section class="slide" data-slide="s3aaaaa" style="background-image:url('assets/c3-bg.webp')"><video data-el="e4aaaaa" src="assets/v.mp4" poster="assets/v-poster.jpg"></video><a data-el="e5aaaaa" href="https://example.com/x">link</a></section>
</body></html>`;

const BASE = 'https://files.example.test/view/abc/index.html?sig=1';

describe('deckPrintHtml', () => {
  test('one page per shown slide at 1920 × 1080, skipped slides left out, notes hidden', () => {
    const out = new DOMParser().parseFromString(deckPrintHtml(DECK, BASE, { notes: false, notesTitle: (n) => `Slide ${n}` }), 'text/html');
    expect(out.querySelector('style#kx-print')?.textContent).toContain('@page{size:1920px 1080px;margin:0}');
    const pages = [...out.body.children].map((c) => c.getAttribute('data-slide') ?? c.className);
    expect(pages).toEqual(['s1aaaaa', 's3aaaaa']);
    expect(out.querySelectorAll('aside.notes')).toHaveLength(0);
    // Assets resolve against the artifact; pictures load at once.
    const img = out.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('https://files.example.test/view/abc/assets/a1-photo.jpg');
    expect(img.hasAttribute('loading')).toBe(false);
  });

  test('with notes: a notes page after each slide, its text kept with its lines', () => {
    const out = new DOMParser().parseFromString(deckPrintHtml(DECK, BASE, { notes: true, notesTitle: (n) => `Slide ${n}` }), 'text/html');
    const pages = [...out.body.children].map((c) => c.getAttribute('data-slide') ?? c.className);
    expect(pages).toEqual(['s1aaaaa', 'kx-print-notes', 's3aaaaa', 'kx-print-notes']);
    const notes = out.querySelectorAll('.kx-print-notes');
    expect(notes[0].querySelector('h2')?.textContent).toBe('Slide 1');
    expect(notes[0].querySelector('p')?.textContent).toBe('First notes\nline two');
    expect(notes[1].querySelector('h2')?.textContent).toBe('Slide 3');
  });
});

describe('deckAssetPaths', () => {
  test('relative files the deck uses: src, poster, inline and sheet url(); never remote links', () => {
    expect(deckAssetPaths(DECK).sort()).toEqual(
      ['assets/a1-photo.jpg', 'assets/bg.png', 'assets/c3-bg.webp', 'assets/v-poster.jpg', 'assets/v.mp4'].sort(),
    );
  });
  test('a deck with no files', () => {
    expect(deckAssetPaths('<html><body><section class="slide"><p>x</p></section></body></html>')).toEqual([]);
  });
  test('a path that leaves the folder is not taken', () => {
    expect(deckAssetPaths('<html><body><img src="../secret.png"><img src="/abs.png"><img src="//cdn.x/y.png"></body></html>')).toEqual([]);
  });
});

describe('safeFileName', () => {
  test('characters a file system refuses become dashes', () => {
    expect(safeFileName('Q3: board / review?')).toBe('Q3- board - review-');
    expect(safeFileName('   ')).toBe('deck');
  });
});
