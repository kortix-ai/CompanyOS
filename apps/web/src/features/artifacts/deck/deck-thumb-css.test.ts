import { describe, expect, test } from 'bun:test';

import {
  THUMB_DOC,
  deckFontCss,
  isFontStylesheet,
  scopeSelectors,
  type CssRuleLike,
} from './deck-thumb-css';

const D = `.${THUMB_DOC}`;

describe('scopeSelectors', () => {
  test('aims :root, html and body at the inner wrapper', () => {
    expect(scopeSelectors('body')).toBe(D);
    expect(scopeSelectors(':root')).toBe(D);
    expect(scopeSelectors('html, body')).toBe(`${D}, ${D}`);
    expect(scopeSelectors('html body .x')).toBe(`${D} .x`);
    expect(scopeSelectors('html>body>section.slide')).toBe(`${D}>section.slide`);
    expect(scopeSelectors('body.dark .x')).toBe(`${D}.dark .x`);
    expect(scopeSelectors(':is(html, body) p')).toBe(`:is(${D}, ${D}) p`);
  });

  test('never yields :host, and rewrites a deck that names :host itself', () => {
    for (const sel of ['body', ':root', ':host', ':host(.a) p', ':host-context(body) .x', 'html :host']) {
      expect(scopeSelectors(sel)).not.toContain(':host');
    }
    expect(scopeSelectors(':host')).toBe(D);
    expect(scopeSelectors(':host(.a) p')).toBe(`${D} p`);
  });

  test('leaves other selectors alone', () => {
    expect(scopeSelectors('.slide .body-copy')).toBe('.slide .body-copy');
    expect(scopeSelectors('#html-note, .rootish')).toBe('#html-note, .rootish');
  });
});

describe('isFontStylesheet', () => {
  test('allows the font hosts over https only', () => {
    expect(isFontStylesheet('https://fonts.googleapis.com/css2?family=Inter')).toBe(true);
    expect(isFontStylesheet('https://fonts.bunny.net/css?family=inter')).toBe(true);
    expect(isFontStylesheet('https://use.typekit.net/abc.css')).toBe(true);
    expect(isFontStylesheet('http://fonts.googleapis.com/css2?family=Inter')).toBe(false);
    expect(isFontStylesheet('https://evil.test/fonts.googleapis.com.css')).toBe(false);
    expect(isFontStylesheet('https://fonts.googleapis.com.evil.test/x.css')).toBe(false);
    expect(isFontStylesheet('https://view.test/a/theme.css')).toBe(false);
    expect(isFontStylesheet('assets/theme.css')).toBe(false);
    expect(isFontStylesheet('javascript:alert(1)')).toBe(false);
  });
});

/** A parsed rule as the browser's CSSOM hands it over. */
const style = (decls: Record<string, string>) => {
  const names = Object.keys(decls);
  return {
    length: names.length,
    item: (i: number) => names[i],
    getPropertyValue: (n: string) => decls[n] ?? '',
  };
};
const fontFace = (decls: Record<string, string>): CssRuleLike => ({ type: 5, style: style(decls) });
const importRule = (href: string): CssRuleLike => ({ type: 3, href });
const styleRule = (decls: Record<string, string>): CssRuleLike => ({ type: 1, style: style(decls) });

describe('deckFontCss', () => {
  const BASE = 'https://view.test/a/index.html';

  test('keeps @font-face blocks with font descriptors only, URLs made absolute', () => {
    const out = deckFontCss(
      [
        fontFace({
          'font-family': '"Brand"',
          src: 'url("fonts/brand.woff2") format("woff2")',
          'font-weight': '400 700',
          'font-display': 'swap',
          position: 'fixed',
          'z-index': '2147483647',
        }),
        styleRule({ position: 'fixed', inset: '0' }),
      ],
      BASE,
    );
    expect(out.css).toBe(
      '@font-face{font-family:"Brand";src:url("https://view.test/a/fonts/brand.woff2") format("woff2");font-weight:400 700;font-display:swap}',
    );
    expect(out.css).not.toContain('position');
    expect(out.css).not.toContain('inset');
    expect(out.stylesheets).toEqual([]);
  });

  test('turns allowed font @imports into stylesheets and drops every other @import', () => {
    const out = deckFontCss(
      [
        importRule('https://fonts.googleapis.com/css2?family=Inter'),
        importRule('https://evil.test/app.css'),
        importRule('theme.css'),
      ],
      BASE,
    );
    expect(out.stylesheets).toEqual(['https://fonts.googleapis.com/css2?family=Inter']);
    expect(out.css).toBe('');
  });

  test('reads @font-face inside grouping rules and skips a face without family or src', () => {
    const out = deckFontCss(
      [
        { type: 4, cssRules: [fontFace({ 'font-family': 'A', src: 'url(https://x.test/a.woff2)' })] },
        fontFace({ 'font-family': 'NoSrc' }),
      ],
      BASE,
    );
    expect(out.css).toBe('@font-face{font-family:A;src:url(https://x.test/a.woff2)}');
  });

  test('drops a descriptor value that would end the block', () => {
    const out = deckFontCss(
      [fontFace({ 'font-family': 'A', src: 'url(a.woff2)', 'font-style': 'normal}body{position:fixed' })],
      '',
    );
    expect(out.css).toBe('@font-face{font-family:A;src:url(a.woff2)}');
  });
});
