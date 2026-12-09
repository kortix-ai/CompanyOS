'use client';

/**
 * The stage: the current slide, letterboxed on the muted canvas, scaled to fit or to a zoom.
 * The deck runs in one `<iframe sandbox="allow-same-origin">` (never `allow-scripts`). Its
 * document is written once through `srcdoc`; every later edit patches that document in place
 * (`syncStage`), so the slide never flashes.
 */

import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useDeck, useDeckStore } from './deck-context';
import { DeckOverlay } from './deck-overlay';
import { showStageSlide, stageSrcdoc, syncStage } from './deck-stage-sync';
import { DeckBaseContext } from './deck-thumb';
import { effectiveScale, FIT_MARGIN, fitScale, SLIDE_H, SLIDE_W } from './deck-view';

/** Room under the slide for the floating bottom bar, besides the fit margin. */
const BAR_ROOM = 20;

export function DeckStage({ title }: { title: string }) {
  const store = useDeckStore();
  const base = useContext(DeckBaseContext);
  const slideHtml = useDeck((s) => s.slideHtml);
  const deck = useDeck((s) => s.deck);
  const current = useDeck((s) => s.currentSlideId);
  const zoom = useDeck((s) => s.zoom);
  const fit = useDeck((s) => s.fitScale);
  const scale = effectiveScale(zoom, fit);

  const editable = useDeck((s) => s.editable);
  const scroller = useRef<HTMLDivElement>(null);
  // The overlay's paint: called once the stage document matches the deck.
  const paint = useRef<(() => void) | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  // Written once: later changes reach the frame through `syncStage`, not a new srcdoc.
  const [srcdoc] = useState(() => {
    const s = store.getState();
    return stageSrcdoc(s.deck, base, s.currentSlideId);
  });

  // The fit scale follows the stage's size.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () =>
      store.getState().setFitScale(fitScale(el.clientWidth, el.clientHeight - BAR_ROOM));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [store]);

  // A new zoom keeps the middle of the slide in the middle of the stage.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || zoom === 'fit') return;
    el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
  }, [zoom]);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!loaded || !doc) return;
    syncStage(doc, deck, slideHtml, base);
    paint.current?.();
  }, [loaded, deck, slideHtml, base]);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!loaded || !doc) return;
    showStageSlide(doc, current);
    paint.current?.();
  }, [loaded, current]);

  const w = Math.round(SLIDE_W * scale);
  const h = Math.round(SLIDE_H * scale);
  return (
    <div
      ref={scroller}
      className={
        zoom === 'fit' ? 'absolute inset-0 overflow-hidden' : 'absolute inset-0 overflow-auto'
      }
      data-testid="deck-stage"
      onPointerDown={(e) => {
        // A press on the canvas around the slide clears the element selection.
        // React bubbles portal events (the stage's context menu) here too: DOM targets only.
        const target = e.target as Element;
        if (!e.currentTarget.contains(target) || target.closest('[data-deck-stage]')) return;
        store.getState().selectElements([]);
      }}
    >
      <div
        className="flex min-h-full min-w-full items-center justify-center"
        style={{
          padding: FIT_MARGIN,
          paddingBottom: FIT_MARGIN + BAR_ROOM,
          width: 'max-content',
          height: 'max-content',
        }}
      >
        <div
          className="relative shrink-0"
          style={{ width: w, height: h, visibility: loaded ? 'visible' : 'hidden' }}
        >
          <div className="absolute inset-0 overflow-hidden shadow-md">
            <iframe
              ref={frame}
              title={title}
              sandbox="allow-same-origin"
              srcDoc={srcdoc}
              tabIndex={-1}
              onLoad={() => setLoaded(true)}
              className="pointer-events-none absolute top-0 left-0 origin-top-left border-0"
              style={{ width: SLIDE_W, height: SLIDE_H, transform: `scale(${scale})` }}
            />
          </div>
          {editable ? (
            <DeckOverlay frame={frame} scale={scale} loaded={loaded} paintRef={paint} />
          ) : null}
        </div>
      </div>
    </div>
  );
}
