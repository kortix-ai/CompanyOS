/**
 * The deck as a print document (the PDF download) and the files it uses (the HTML download).
 * Framework-free. The print document has one 1920 × 1080 page per shown slide
 * (`@page{size:1920px 1080px;margin:0}` = 1440 × 810 pt, the same page the `kortix-slides`
 * deck tool prints), and with notes a notes page after each slide.
 */
import { parseDeck, serializeDeck } from './deck-model';
import { absolutizeTree } from './deck-urls';

export const PRINT_STYLE_ID = 'kx-print';

const PRINT_CSS = `@page{size:1920px 1080px;margin:0}
html,body{margin:0!important;padding:0!important;width:1920px!important;background:#fff!important;display:block!important;overflow:visible!important}
body>:not(section.slide):not(section.kx-print-notes){display:none!important}
body>section.slide,body>section.kx-print-notes{width:1920px!important;height:1080px!important;margin:0!important;overflow:hidden!important;break-inside:avoid;break-after:page;page-break-after:always;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body>section:last-child{break-after:auto;page-break-after:auto}
section.slide>aside.notes{display:none!important}
video::-webkit-media-controls{display:none!important}
.kx-print-notes{display:block;position:relative;box-sizing:border-box;padding:120px 140px;background:#fff;color:#14161f;font:400 32px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.kx-print-notes h2{margin:0 0 40px;font:600 40px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;color:#5b6070}
.kx-print-notes p{margin:0;white-space:pre-wrap}`;

export interface PrintOptions {
  /** A notes page after each slide. */
  notes: boolean;
  /** The heading of a notes page: the slide's number in the deck. */
  notesTitle: (n: number) => string;
}

/** The deck as one HTML document to print: skipped slides out, assets absolute, notes as pages. */
export function deckPrintHtml(html: string, baseUrl: string, options: PrintOptions): string {
  const deck = parseDeck(html);
  const doc = deck.doc;
  const slides = deck.slideElements();
  slides.forEach((slide, i) => {
    const aside = [...slide.children].find((c) => c.localName === 'aside' && c.classList.contains('notes'));
    const text = aside?.textContent?.trim() ?? '';
    aside?.remove();
    if (slide.hasAttribute('data-skip')) {
      slide.remove();
      return;
    }
    if (!options.notes) return;
    const page = doc.createElement('section');
    page.className = 'kx-print-notes';
    const h2 = doc.createElement('h2');
    h2.textContent = options.notesTitle(i + 1);
    const p = doc.createElement('p');
    p.textContent = text;
    page.append(h2, p);
    slide.after(page);
  });
  for (const img of doc.querySelectorAll('img[loading]')) img.removeAttribute('loading');
  absolutizeTree(doc, baseUrl);
  const style = doc.createElement('style');
  style.id = PRINT_STYLE_ID;
  style.textContent = PRINT_CSS;
  doc.head.appendChild(style);
  const title = doc.querySelector('title');
  if (!title?.textContent) {
    const t = title ?? doc.head.appendChild(doc.createElement('title'));
    t.textContent = 'Deck';
  }
  return serializeDeck(doc);
}

const URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;

/** A path inside the deck's folder: relative, no scheme, never `..` out of it. */
function localPath(value: string): string | null {
  const v = value.trim().split(/[?#]/)[0];
  if (!v || /^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('/') || v.startsWith('#')) return null;
  const parts: string[] = [];
  for (const part of v.replace(/^\.\//, '').split('/')) {
    if (part === '..') return null;
    if (part && part !== '.') parts.push(part);
  }
  return parts.length ? decodeURIComponentSafe(parts.join('/')) : null;
}

const decodeURIComponentSafe = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Every file of the deck's folder its HTML points at (pictures, videos, posters, CSS `url()`). */
export function deckAssetPaths(html: string | Document): string[] {
  const doc = typeof html === 'string' ? new DOMParser().parseFromString(html, 'text/html') : html;
  const found = new Set<string>();
  const add = (v: string | null) => {
    const p = v ? localPath(v) : null;
    if (p) found.add(p);
  };
  for (const el of doc.querySelectorAll('[src],[poster]')) {
    add(el.getAttribute('src'));
    add(el.getAttribute('poster'));
  }
  // `href` only where it loads a file into the deck (a stylesheet or an svg `<image>`), not a link.
  for (const el of doc.querySelectorAll('link[rel~="stylesheet"][href], image[href]')) add(el.getAttribute('href'));
  const css = [
    ...[...doc.querySelectorAll('style')].map((s) => s.textContent ?? ''),
    ...[...doc.querySelectorAll('[style]')].map((s) => s.getAttribute('style') ?? ''),
  ].join('\n');
  for (const m of css.matchAll(URL_RE)) add(m[2]);
  return [...found];
}

/** A title as a file name: characters a file system refuses become dashes. */
export function safeFileName(name: string, fallback = 'deck'): string {
  return name.replace(/[\\/:*?"<>|]+/g, '-').trim() || fallback;
}
