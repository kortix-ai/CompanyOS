/**
 * The three-way merge after an agent wrote the deck during an Ask turn. Framework-free.
 *
 * `base` is the deck when the Ask was sent (or when the last agent write of that turn loaded),
 * `mine` is the deck on screen now, `theirs` is the file the agent wrote. Per `data-el`:
 *
 * - the person did not change it: the agent's version;
 * - the person changed it and the agent did not: the person's version;
 * - both changed it differently: the agent's version, and its id is in `conflicts`.
 *
 * An element is compared whole when it holds no other element, and by its own attributes when
 * it does (a group: its box), so a moved group and an agent edit inside it both stay. Elements
 * and slides the person added stay; ones the person deleted go unless the agent changed them.
 * Slide attributes and speaker notes, and the comments template, follow the same rule.
 */
import { commentsText, parseComments, setCommentsIn } from './deck-comments-model';
import { parseDeck, serializeDeck, type DeckOpResult } from './deck-model';

export interface MergeResult {
  /** The deck to show: `theirs` unchanged when the person had nothing to keep. */
  html: string;
  /** Elements both sides changed: the agent's version won. */
  conflicts: string[];
}

const EL = '[data-el]';

const isLeaf = (el: Element) => !el.querySelector(EL);

/** The element's own attributes, in a stable order. */
function ownSig(el: Element): string {
  return [...el.attributes]
    .map((a) => `${a.name}=${a.value}`)
    .sort()
    .join('\u0000');
}

const elSig = (el: Element) => (isLeaf(el) ? el.outerHTML : ownSig(el));

const notesOf = (slide: Element) => slide.querySelector(':scope > aside.notes');
const slideSig = (slide: Element) => `${ownSig(slide)}\u0001${notesOf(slide)?.textContent ?? ''}`;

const slidesOf = (doc: Document) =>
  [...doc.body.children].filter((c) => c.localName === 'section' && c.classList.contains('slide'));

function byId(doc: Document, attr: 'data-el' | 'data-slide'): Map<string, Element> {
  const map = new Map<string, Element>();
  for (const el of doc.querySelectorAll(`[${attr}]`)) {
    const id = el.getAttribute(attr)!;
    if (!map.has(id)) map.set(id, el);
  }
  return map;
}

function copyAttributes(from: Element, to: Element) {
  for (const name of to.getAttributeNames()) if (!from.hasAttribute(name)) to.removeAttribute(name);
  for (const a of [...from.attributes]) to.setAttribute(a.name, a.value);
}

/** Where a node goes in `parent` of the target: after its previous kept sibling, else before the next. */
function insertLike(source: Element, clone: Element, parent: Element, find: (id: string) => Element | null, attr: string) {
  let prev = source.previousElementSibling;
  while (prev) {
    const id = prev.getAttribute(attr);
    const at = id ? find(id) : null;
    if (at && at.parentElement === parent) {
      at.after(clone);
      return;
    }
    prev = prev.previousElementSibling;
  }
  let next = source.nextElementSibling;
  while (next) {
    const id = next.getAttribute(attr);
    const at = id ? find(id) : null;
    if (at && at.parentElement === parent) {
      at.before(clone);
      return;
    }
    next = next.nextElementSibling;
  }
  // Last: before a slide's notes, or before the comments at the end of the body.
  const last = parent.matches('section.slide')
    ? notesOf(parent)
    : parent.querySelector(':scope > template[data-comments]');
  if (last) last.before(clone);
  else parent.appendChild(clone);
}

export function mergeAgentEdit(base: string, mine: string, theirs: string): MergeResult {
  if (mine === base || mine === theirs) return { html: theirs, conflicts: [] };
  const B = parseDeck(base).doc;
  const M = parseDeck(mine).doc;
  const T = parseDeck(theirs).doc;
  const conflicts: string[] = [];
  let changed = false;

  // ── Slides ──
  const bSlides = byId(B, 'data-slide');
  const tSlides = () => byId(T, 'data-slide');
  for (const m of slidesOf(M)) {
    const id = m.getAttribute('data-slide');
    if (!id) continue;
    const b = bSlides.get(id);
    const t = tSlides().get(id);
    if (!b) {
      if (t) continue;
      const clone = T.importNode(m, true) as Element;
      // Its elements may have moved here from other slides: one copy of each id.
      for (const inner of clone.querySelectorAll(EL)) {
        const other = byId(T, 'data-el').get(inner.getAttribute('data-el')!);
        other?.remove();
      }
      insertLike(m, clone, T.body, (sid) => tSlides().get(sid) ?? null, 'data-slide');
      changed = true;
      continue;
    }
    if (!t || slideSig(m) === slideSig(b) || slideSig(t) !== slideSig(b)) continue;
    copyAttributes(m, t);
    const mNotes = notesOf(m);
    const tNotes = notesOf(t);
    if (mNotes && tNotes) tNotes.textContent = mNotes.textContent;
    else if (mNotes) t.appendChild(T.importNode(mNotes, true));
    else tNotes?.remove();
    changed = true;
  }
  const mSlides = byId(M, 'data-slide');
  for (const [id, b] of bSlides) {
    if (mSlides.has(id)) continue;
    const t = tSlides().get(id);
    if (t && t.outerHTML === b.outerHTML) {
      t.remove();
      changed = true;
    }
  }

  // ── Elements ──
  const bEls = byId(B, 'data-el');
  const tEls = () => byId(T, 'data-el');
  const handled = new Set<string>();
  for (const m of M.querySelectorAll(EL)) {
    const id = m.getAttribute('data-el')!;
    if (handled.has(id)) continue;
    const b = bEls.get(id);
    const t = tEls().get(id);
    if (!b) {
      if (t) continue;
      // Added by the person: placed in the same parent, next to the same sibling.
      const parentSrc = m.parentElement?.closest('[data-el], section.slide');
      if (!parentSrc) continue;
      const parentId = parentSrc.getAttribute('data-el') ?? parentSrc.getAttribute('data-slide');
      const parent = parentSrc.hasAttribute('data-el') ? tEls().get(parentId!) : tSlides().get(parentId!);
      if (!parent) continue;
      const clone = T.importNode(m, true) as Element;
      for (const inner of clone.querySelectorAll(EL)) {
        const innerId = inner.getAttribute('data-el')!;
        handled.add(innerId);
        tEls().get(innerId)?.remove();
      }
      insertLike(m, clone, parent, (eid) => tEls().get(eid) ?? null, 'data-el');
      changed = true;
      continue;
    }
    if (elSig(m) === elSig(b) && isLeaf(m) === isLeaf(b)) continue;
    if (!t) {
      conflicts.push(id);
      continue;
    }
    if (elSig(t) === elSig(m)) continue;
    if (elSig(t) !== elSig(b) || isLeaf(t) !== isLeaf(b)) {
      conflicts.push(id);
      continue;
    }
    if (isLeaf(m)) t.replaceWith(T.importNode(m, true));
    else copyAttributes(m, t);
    changed = true;
  }
  const mEls = byId(M, 'data-el');
  for (const [id, b] of bEls) {
    if (mEls.has(id)) continue;
    const t = tEls().get(id);
    if (!t) continue;
    if (t.outerHTML === b.outerHTML) {
      t.remove();
      changed = true;
    } else conflicts.push(id);
  }

  // ── Comments ──
  const bText = commentsText(B);
  const mText = commentsText(M);
  const tText = commentsText(T);
  if (mText !== bText && mText !== tText) {
    const mine = parseComments(mText);
    if (tText === bText) setCommentsIn(T, mine);
    else {
      // Both changed: every comment of either side, the person's copy where both have one.
      const ids = new Set(mine.map((c) => c.id));
      setCommentsIn(T, [...parseComments(tText).filter((c) => !ids.has(c.id)), ...mine]);
    }
    changed = true;
  }

  return { html: changed ? serializeDeck(T) : theirs, conflicts };
}

/** Put `mine`'s version of `ids` back into `current` (the conflict toast's Undo). */
export function restoreElements(current: string, mine: string, ids: readonly string[]): DeckOpResult {
  const C = parseDeck(current).doc;
  const M = parseDeck(mine).doc;
  const cEls = byId(C, 'data-el');
  const mEls = byId(M, 'data-el');
  const slides = new Set<string>();
  for (const id of ids) {
    const c = cEls.get(id);
    const m = mEls.get(id);
    if (!c || !m || !c.isConnected) continue;
    const slide = c.closest('section.slide')?.getAttribute('data-slide');
    c.replaceWith(C.importNode(m, true));
    if (slide) slides.add(slide);
  }
  if (!slides.size) return { html: current, slides: [] };
  return { html: serializeDeck(C), slides: [...slides] };
}
