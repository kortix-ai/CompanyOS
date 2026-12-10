/**
 * What an Ask Kortix from the deck editor is about, and the context block sent with it.
 * Framework-free. The block is plain text the agent reads: the artifact, the entry file, the
 * slide and elements (id, kind, a short excerpt) and the rule to edit only those.
 */
import { elementKind, type Deck, type ElementKind } from './deck-model';
import type { AskTarget } from './deck-store';

/** The longest excerpt of an element's text sent with an Ask, in characters. */
export const EXCERPT_MAX = 200;

export interface AskElement {
  id: string;
  kind: ElementKind;
  /** The text style's display name (`ts-title` → `Title`), or null. */
  style: string | null;
  excerpt: string;
}

export type AskScope =
  | { kind: 'elements'; slideId: string; slideNumber: number; elements: AskElement[] }
  | { kind: 'slide'; slideId: string; slideNumber: number }
  | { kind: 'deck' };

const titleCase = (name: string) =>
  name
    .split('-')
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');

function excerptOf(el: Element): string {
  const raw = el.localName === 'img' ? (el.getAttribute('alt') ?? '') : (el.textContent ?? '');
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length <= EXCERPT_MAX ? flat : `${flat.slice(0, EXCERPT_MAX - 1).trimEnd()}…`;
}

/** The scope of an Ask: the selected elements, else the slide, else the whole deck. */
export function askScope(deck: Deck, target: AskTarget): AskScope {
  const slides = deck.slides();
  const at = slides.findIndex((s) => s.id === target.slideId);
  if (at < 0 || !target.slideId) return { kind: 'deck' };
  const slideNumber = at + 1;
  const elements: AskElement[] = [];
  for (const id of target.elementIds) {
    const el = deck.element(id);
    if (!el) continue;
    const style = [...el.classList].find((c) => c.startsWith('ts-'));
    elements.push({ id, kind: elementKind(el), style: style ? titleCase(style.slice(3)) : null, excerpt: excerptOf(el) });
  }
  if (!elements.length) return { kind: 'slide', slideId: target.slideId, slideNumber };
  return { kind: 'elements', slideId: target.slideId, slideNumber, elements };
}

const quote = (s: string) => `"${s.replace(/\s+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** The person's words, then the context block, then the marker line (`askMarker`). */
export function askContext({
  text,
  artifactId,
  entry,
  scope,
  marker,
}: {
  text: string;
  artifactId: string;
  entry: string;
  scope: AskScope;
  marker: string;
}): string {
  const lines = ['Deck edit context (from the deck editor):', `artifact: ${artifactId}`, `entry: ${entry}`, `scope: ${scope.kind}`];
  if (scope.kind !== 'deck') lines.push(`slide: ${scope.slideId} (slide ${scope.slideNumber})`);
  if (scope.kind === 'elements') {
    lines.push('elements:');
    for (const e of scope.elements) lines.push(`- ${e.id} (${e.kind}): ${quote(e.excerpt)}`);
  }
  const what =
    scope.kind === 'elements'
      ? `Edit only these elements in ${entry}`
      : scope.kind === 'slide'
        ? `Edit only slide ${scope.slideId} in ${entry}`
        : `Edit the deck in ${entry}`;
  lines.push(
    `${what}, in this artifact. Keep every other data-slide and data-el id, and every other byte, unchanged. ` +
      'Keep <template data-comments> unchanged. Follow the kortix-slides skill.',
  );
  lines.push(marker);
  return `${text.trim()}\n\n${lines.join('\n')}`;
}
