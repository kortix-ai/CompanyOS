'use client';

import { useEffect, type RefObject } from 'react';

import { RAIL_ATTR } from './deck-rail';
import type { DeckStore } from './deck-store';

const isTyping = (el: Element | null) =>
  !!el &&
  (el.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]') ||
    el.closest('[contenteditable="true"]') !== null);

/**
 * The deck editor's keyboard. Keys act only while focus is inside `root` or on the body (not in the chat
 * beside it). Slide keys wait while text is being typed or an element is selected.
 */
export function useDeckKeys(root: RefObject<HTMLElement | null>, store: DeckStore | null) {
  useEffect(() => {
    if (!store) return;
    const onKey = (e: KeyboardEvent) => {
      const el = root.current;
      const focused = document.activeElement;
      // Focus on the body (a removed control, a closed menu) still belongs to the open deck.
      if (!el || !focused || e.defaultPrevented || e.isComposing) return;
      if (focused !== document.body && !el.contains(focused)) return;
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
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [root, store]);
}
