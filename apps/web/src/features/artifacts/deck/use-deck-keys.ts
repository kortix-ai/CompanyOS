'use client';

import { useEffect, type RefObject } from 'react';

import { RAIL_ATTR } from './deck-rail';
import type { DeckStore } from './deck-store';

const isTyping = (el: Element | null) =>
  !!el &&
  (el.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]') ||
    el.closest('[contenteditable="true"]') !== null);

/**
 * True when a key press belongs to the deck: focus is inside the editor root or its header
 * controls. The body (a removed control, a closed menu) counts only when the last focus before
 * it was inside the deck; never by default, so the chat beside the deck keeps its keys.
 */
export function deckOwnsFocus({
  focused,
  body,
  root,
  header,
  lastInside,
}: {
  focused: Element | null;
  body: HTMLElement;
  root: HTMLElement;
  header: HTMLElement | null;
  lastInside: boolean;
}): boolean {
  if (!focused) return false;
  if (root.contains(focused) || (header?.contains(focused) ?? false)) return true;
  return focused === body && lastInside;
}

/**
 * The deck editor's keyboard. Keys act only while the deck owns the focus (`deckOwnsFocus`).
 * Slide keys wait while text is being typed or an element is selected.
 */
export function useDeckKeys(
  root: RefObject<HTMLElement | null>,
  store: DeckStore | null,
  header: HTMLElement | null = null,
) {
  useEffect(() => {
    if (!store) return;
    // Where focus went last, besides the body: the body belongs to whoever had focus before it.
    let lastInside = false;
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target || target === document.body) return;
      const el = root.current;
      lastInside = !!el && (el.contains(target) || (header?.contains(target) ?? false));
    };
    const onKey = (e: KeyboardEvent) => {
      const el = root.current;
      const focused = document.activeElement;
      if (!el || !focused || e.defaultPrevented || e.isComposing) return;
      if (!deckOwnsFocus({ focused, body: document.body, root: el, header, lastInside })) return;
      // A menu or dialog opened from the editor keeps its own keys.
      if (focused.closest('[role="menu"], [role="dialog"]')) return;
      const s = store.getState();
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key;
      const typing = isTyping(focused);
      const run = (fn: () => void) => {
        e.preventDefault();
        fn();
      };

      if (mod && !e.altKey) {
        const lower = key.toLowerCase();
        if (lower === 'z') return run(e.shiftKey ? s.redo : s.undo);
        if (lower === 'y' && !e.shiftKey) return run(s.redo);
        if (key === '+' || key === '=') return run(s.zoomIn);
        if (key === '-' || key === '_') return run(s.zoomOut);
        if (key === '0') return run(() => s.setZoom('fit'));
        if (key === 'Enter') return run(() => s.requestPresent(e.shiftKey));
        if (lower === 'd' && focused.closest(`[${RAIL_ATTR}]`) && s.editable) {
          return run(() => {
            for (const id of s.selection.slides.length
              ? s.selection.slides
              : [s.currentSlideId].filter((x): x is string => !!x))
              store.getState().duplicateSlide(id);
          });
        }
        return;
      }
      if (key === 'F5') return run(() => s.requestPresent(e.shiftKey));
      if (typing || e.altKey) return;

      if (
        (key === 'Delete' || key === 'Backspace') &&
        focused.closest(`[${RAIL_ATTR}]`) &&
        s.editable
      ) {
        const ids = s.selection.slides.length
          ? s.selection.slides
          : s.currentSlideId
            ? [s.currentSlideId]
            : [];
        const rail = focused.closest<HTMLElement>(`[${RAIL_ATTR}]`);
        return run(() => {
          // The focused thumbnail goes away with its slide: the keyboard stays in the rail.
          if (s.deleteSlides(ids)) rail?.focus({ preventScroll: true });
        });
      }
      if (s.selection.elements.length) return;
      if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp')
        return run(() => s.step(-1));
      if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'PageDown')
        return run(() => s.step(1));
      if (key === 'Home') return run(() => s.goToIndex(0));
      if (key === 'End') return run(() => s.goToIndex(s.slides.length - 1));
    };
    document.addEventListener('focusin', onFocusIn);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('keydown', onKey);
    };
  }, [root, store, header]);
}
