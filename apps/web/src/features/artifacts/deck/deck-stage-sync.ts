/**
 * The stage document: the deck in one sandboxed iframe, written once (`stageSrcdoc`) and then
 * patched in place (`syncStage`), so an edit never reloads the frame. Asset URLs in the stage are
 * made absolute (`deck-urls.ts`): the app's CSP ignores the frame's `<base href>`. Framework-free.
 */
import { serializeDeck, type Deck } from './deck-model';
import { absolutizeTree } from './deck-urls';

export const STAGE_STYLE_ID = 'kx-stage';

const escapeAttr = (value: string) => value.replace(/["\\]/g, '\\$&');

/** The editor's own CSS in the stage: one slide at the top left, nothing else of the page. */
export function stageCss(slideId: string | null): string {
  return [
    'html,body{margin:0!important;padding:0!important;width:1920px!important;height:1080px!important;overflow:hidden!important;background:transparent!important;display:block!important}',
    'body>:not(section.slide){display:none!important}',
    'body>section.slide{margin:0!important}',
    'section.slide>aside.notes{display:none!important}',
    slideId === null
      ? 'body>section.slide{display:none!important}'
      : `body>section.slide:not([data-slide="${escapeAttr(slideId)}"]){display:none!important}`,
  ].join('\n');
}

/** The first document of the stage: the deck, `<base href>` for its assets, the stage CSS. */
export function stageSrcdoc(deck: Deck, baseUrl: string, slideId: string | null): string {
  const doc = deck.doc.cloneNode(true) as Document;
  absolutizeTree(doc, baseUrl);
  // Speaker notes never show on a slide; `syncStage` writes slides without them too.
  for (const notes of doc.querySelectorAll('body > section.slide > aside.notes')) notes.remove();
  const head = doc.head;
  if (baseUrl) {
    const base = doc.createElement('base');
    base.setAttribute('href', baseUrl);
    head.insertBefore(base, head.firstChild);
  }
  const style = doc.createElement('style');
  style.id = STAGE_STYLE_ID;
  style.textContent = stageCss(slideId);
  head.appendChild(style);
  return serializeDeck(doc);
}

/** Show `slideId` in a stage document. */
export function showStageSlide(doc: Document, slideId: string | null): void {
  let style = doc.getElementById(STAGE_STYLE_ID);
  if (!style) {
    style = doc.createElement('style');
    style.id = STAGE_STYLE_ID;
    doc.head.appendChild(style);
  }
  const css = stageCss(slideId);
  if (style.textContent !== css) style.textContent = css;
}

// The HTML each stage node was last written from: a slide is replaced only when it changed.
const written = new WeakMap<Node, string>();

const headKey = (head: Element) =>
  [...head.children]
    .filter(
      (el) =>
        el.localName === 'style' ||
        (el.localName === 'link' && /stylesheet/i.test(el.getAttribute('rel') ?? '')),
    )
    .map((el) => el.outerHTML)
    .join('\n');

/**
 * Bring a stage document to `deck`: the head's styles and stylesheet links, and each slide whose
 * HTML changed, in deck order. Unchanged slides keep their nodes (no reflow of images, no
 * flash). Returns the ids of the slides it wrote.
 */
export function syncStage(
  doc: Document,
  deck: Deck,
  slideHtml: Record<string, string>,
  baseUrl = '',
): string[] {
  const head = doc.head;
  const wantHead = headKey(deck.doc.head);
  if (written.get(head) !== wantHead) {
    for (const el of [...head.children]) {
      if (el.id === STAGE_STYLE_ID || el.localName === 'base') continue;
      if (
        el.localName === 'style' ||
        (el.localName === 'link' && /stylesheet/i.test(el.getAttribute('rel') ?? ''))
      )
        el.remove();
    }
    const stage = doc.getElementById(STAGE_STYLE_ID);
    for (const el of deck.doc.head.children) {
      const isSheet =
        el.localName === 'style' ||
        (el.localName === 'link' && /stylesheet/i.test(el.getAttribute('rel') ?? ''));
      if (isSheet) {
        const copy = doc.importNode(el, true) as Element;
        absolutizeTree(copy, baseUrl);
        head.insertBefore(copy, stage);
      }
    }
    written.set(head, wantHead);
  }

  const body = doc.body;
  const current = new Map<string, Element>();
  for (const el of [...body.children]) {
    if (el.localName === 'section' && el.classList.contains('slide')) {
      const id = el.getAttribute('data-slide');
      if (id && !current.has(id)) current.set(id, el);
      else el.remove();
    }
  }

  const changed: string[] = [];
  const order = deck.slideElements().map((el) => el.getAttribute('data-slide') ?? '');
  let prev: Element | null = null;
  for (const id of order) {
    const html = slideHtml[id];
    if (html === undefined) continue;
    let el = current.get(id) ?? null;
    if (!el || (written.get(el) ?? el.outerHTML) !== html) {
      const template = doc.createElement('template');
      template.innerHTML = html;
      const next = template.content.firstElementChild;
      if (!next) continue;
      absolutizeTree(next, baseUrl);
      if (el) el.replaceWith(next);
      el = next;
      written.set(el, html);
      changed.push(id);
    }
    current.delete(id);
    // Keep deck order: each slide right after the one before it.
    const want: Element | null = prev ? prev.nextElementSibling : firstSlide(body);
    if (want !== el) {
      if (prev) prev.after(el);
      else body.insertBefore(el, firstSlide(body));
    }
    prev = el;
  }
  for (const el of current.values()) el.remove();
  return changed;
}

function firstSlide(body: Element): Element | null {
  return (
    [...body.children].find((c) => c.localName === 'section' && c.classList.contains('slide')) ??
    null
  );
}
