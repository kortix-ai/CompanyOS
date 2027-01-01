'use client';

import { useEffect } from 'react';

/** A viewport shorter than the page by more than this has the on-screen keyboard open (px). */
const KEYBOARD_MIN = 120;

/**
 * For a page that is exactly as tall as the window and scrolls inside. To show
 * a focused field above the on-screen keyboard, iOS moves the whole window up,
 * and can leave it there once the keyboard is gone: the header stays off the
 * screen with a blank area under the message box. This puts the window back.
 */
export function useWindowAtTop() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const settle = () => {
      const keyboard = document.documentElement.clientHeight - viewport.height > KEYBOARD_MIN;
      if (keyboard || viewport.scale > 1.01 || window.scrollY === 0) return;
      window.scrollTo({ top: 0, behavior: 'instant' });
    };
    viewport.addEventListener('resize', settle);
    return () => viewport.removeEventListener('resize', settle);
  }, []);
}
