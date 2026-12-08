'use client';

import { kindIconSvg, type LibraryKind } from '@kortix/ui/kind-glyphs';
import { useEffect } from 'react';

/**
 * While an artifact is open, the browser tab shows its kind's glyph (the blue doc, the orange
 * slides, the green sheet) instead of the Kortix mark. The site's own icon links are paused, not
 * removed, and come back when the page closes or the kind changes.
 */
export function useKindFavicon(kind: LibraryKind | null) {
  useEffect(() => {
    if (!kind) return;
    const site = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')];
    for (const link of site) link.rel = 'kx-paused-icon';
    const link = document.createElement('link');
    link.rel = 'icon';
    link.type = 'image/svg+xml';
    link.href = `data:image/svg+xml,${encodeURIComponent(kindIconSvg(kind))}`;
    document.head.append(link);
    return () => {
      link.remove();
      for (const paused of site) paused.rel = 'icon';
    };
  }, [kind]);
}
