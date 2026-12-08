'use client';

/**
 * A slide thumbnail: the slide's sanitized HTML and the deck's head CSS in a shadow root,
 * scaled from 1920 × 1080 with a CSS transform. It draws what the stage draws, without an
 * iframe per slide. A thumbnail renders once it scrolls near the view, and again only when its
 * slide's HTML or the deck's CSS changes.
 */

import { cn } from '@kortix/ui';
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { useDeck } from './deck-context';
import { sanitize } from './deck-model';
import { absoluteCssUrls, absoluteUrl, absolutizeTree } from './deck-urls';
import { SLIDE_H, SLIDE_W } from './deck-view';

/** The artifact's view URL: relative asset paths in the deck resolve against it. */
export const DeckBaseContext = createContext<string>('');

const FRAME_CSS = `
:host{all:initial;display:block;position:absolute;inset:0;overflow:hidden;contain:strict}
.kx-frame{position:absolute;left:0;top:0;width:${SLIDE_W}px;height:${SLIDE_H}px;overflow:hidden;transform-origin:0 0;pointer-events:none;user-select:none}
.kx-frame>.slide{margin:0}
.kx-frame aside.notes{display:none!important}
`;

/** The document selectors of a deck's CSS (`:root`, `html`, `body`) aimed at the shadow host. */
export function hostSelectors(selector: string): string {
  return selector
    .replace(/(^|[\s,>+~(])(:root|html|body)(?=$|[\s,>+~:.[#)])/g, '$1:host')
    .replace(/:host(\s+:host)+/g, ':host');
}

function retarget(rules: CSSRuleList) {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) {
      const next = hostSelectors(rule.selectorText);
      if (next !== rule.selectorText) rule.selectorText = next;
    }
    if ('cssRules' in rule && (rule as CSSGroupingRule).cssRules)
      retarget((rule as CSSGroupingRule).cssRules);
  }
}

// One sheet for every thumbnail of the open deck, rebuilt when its CSS changes.
let cached: { key: string; sheets: CSSStyleSheet[] } | null = null;

function deckSheets(headCss: string, base: string): CSSStyleSheet[] {
  const key = `${base}\n${headCss}`;
  if (cached?.key === key) return cached.sheets;
  const frame = new CSSStyleSheet();
  frame.replaceSync(FRAME_CSS);
  const deck = new CSSStyleSheet();
  // `replaceSync` drops `@import`; the editor loads a deck's web fonts into the page instead.
  deck.replaceSync(absoluteCssUrls(headCss, base));
  retarget(deck.cssRules);
  cached = { key, sheets: [deck, frame] };
  return cached.sheets;
}

/** A sanitized copy of one slide with its asset URLs made absolute. */
function slideFragment(html: string, base: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  const content = template.content;
  sanitize(content);
  absolutizeTree(content, base);
  return content;
}

/** True once the element has come within 300px of the view. */
function useSeen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true);
          io.disconnect();
        }
      },
      { rootMargin: '300px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

export const DeckThumb = memo(function DeckThumb({
  slideId,
  className,
}: {
  slideId: string;
  className?: string;
}) {
  const html = useDeck((s) => s.slideHtml[slideId]);
  const headCss = useDeck((s) => s.headCss);
  const base = useContext(DeckBaseContext);
  const box = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const seen = useSeen(box);

  useLayoutEffect(() => {
    const el = host.current;
    if (!seen || !el || html === undefined) return;
    const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    root.adoptedStyleSheets = deckSheets(headCss, base);
    let frame = root.querySelector<HTMLDivElement>('.kx-frame');
    if (!frame) {
      frame = document.createElement('div');
      frame.className = 'kx-frame';
      frame.setAttribute('aria-hidden', 'true');
      root.appendChild(frame);
    }
    frame.replaceChildren(slideFragment(html, base));
  }, [seen, html, headCss, base]);

  // The scale follows the thumbnail's width, without a React render.
  useLayoutEffect(() => {
    const el = host.current;
    if (!seen || !el) return;
    const apply = () => {
      const frame = el.shadowRoot?.querySelector<HTMLDivElement>('.kx-frame');
      if (frame) frame.style.transform = `scale(${el.clientWidth / SLIDE_W})`;
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [seen, html]);

  return (
    <div ref={box} className={cn('bg-muted relative aspect-video overflow-hidden', className)}>
      <div ref={host} className="absolute inset-0" />
    </div>
  );
});

/**
 * The deck's web fonts in the page itself: a shadow root does not register `@font-face`, but
 * it uses the page's fonts. Stylesheet links and the `@font-face` and `@import` rules of the
 * deck's CSS are added to `<head>` while the editor is open.
 */
export function DeckFonts() {
  const links = useDeck((s) => s.fontLinks);
  const headCss = useDeck((s) => s.headCss);
  const base = useContext(DeckBaseContext);
  const linkKey = links.join('\n');
  useEffect(() => {
    const added: Element[] = [];
    for (const href of linkKey ? linkKey.split('\n') : []) {
      const url = absoluteUrl(href, base || window.location.href);
      if (!/^https?:/i.test(url)) continue;
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = url;
      link.dataset.kxDeckFont = '';
      document.head.appendChild(link);
      added.push(link);
    }
    const rules = [
      ...(headCss.match(/@import\s+[^;]+;/g) ?? []),
      ...(headCss.match(/@font-face\s*\{[^}]*\}/g) ?? []),
    ];
    if (rules.length) {
      const style = document.createElement('style');
      style.dataset.kxDeckFont = '';
      style.textContent = absoluteCssUrls(rules.join('\n'), base);
      document.head.appendChild(style);
      added.push(style);
    }
    return () => {
      for (const el of added) el.remove();
    };
  }, [linkKey, headCss, base]);
  return null;
}
