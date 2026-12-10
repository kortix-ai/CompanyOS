/**
 * The Node-side helpers of `deck.ts export --pptx` that need no browser: screenshot clips, putting
 * screenshots into a measured slide, and the deck server's path check. No DOM types, so the
 * starter package's tests typecheck it.
 */
import { resolve, sep } from 'node:path';

/** A snapshot `pptx-page.ts` asks for: `kxsnap:<n>` in a measured slide. */
export const SNAP_TOKEN = 'kxsnap:';

const W = 1920;
const H = 1080;

export interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnapRequest {
  n: number;
  format: 'png' | 'jpeg';
  /** 2 for element snapshots, 1 for a slide background. */
  scale: number;
  /** The CSS color under a JPEG. */
  base?: string;
  /** Slide px; the slide sits at the page's top left. */
  crop: Crop;
}

/** The parts of a measured slide (`deck-export-pptx.ts` MeasuredSlide) this file touches. */
export interface SnapSlide {
  background: { image?: string };
  elements: { kind: string; id: string; src?: string; box: Crop & { rotate: number } }[];
  missing?: number;
}

export interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Shot {
  src: string;
  crop: Crop;
  clip: Clip;
}

/** The part of `crop` on the slide, as a Playwright screenshot clip; null when none of it is. */
export function screenshotClip(crop: Crop): Clip | null {
  const x0 = Math.max(0, crop.x);
  const y0 = Math.max(0, crop.y);
  const x1 = Math.min(W, crop.x + crop.w);
  const y1 = Math.min(H, crop.y + crop.h);
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

const tokenOf = (src: string | undefined): number | null =>
  src?.startsWith(SNAP_TOKEN) ? Number(src.slice(SNAP_TOKEN.length)) : null;

/**
 * Put the screenshots into a measured slide. A part without a shot is left out (the background
 * falls back to its color) and counted in `slide.missing`. A shot cut at the slide edge moves its
 * unrotated box to the part that was drawn. Returns the parts left out.
 */
export function fillSnapshots(slide: SnapSlide, shots: ReadonlyMap<number, Shot | null>): number {
  let missing = 0;
  const bg = tokenOf(slide.background.image);
  if (bg !== null) {
    const shot = shots.get(bg);
    if (shot) slide.background.image = shot.src;
    else {
      delete slide.background.image;
      missing++;
    }
  }
  slide.elements = slide.elements.filter((el) => {
    if (el.kind !== 'snapshot') return true;
    const n = tokenOf(el.src);
    if (n === null) return true;
    const shot = shots.get(n);
    if (!shot) {
      missing++;
      return false;
    }
    el.src = shot.src;
    const { crop, clip } = shot;
    const cut = clip.x !== crop.x || clip.y !== crop.y || clip.width !== crop.w || clip.height !== crop.h;
    if (cut && Math.abs(el.box.rotate % 360) < 0.01) {
      el.box = { ...el.box, x: el.box.x + (clip.x - crop.x), y: el.box.y + (clip.y - crop.y), w: clip.width, h: clip.height };
    }
    return true;
  });
  if (missing) slide.missing = (slide.missing ?? 0) + missing;
  return missing;
}

/** The file a request path names inside the deck folder; null outside it or for a dot-file. */
export function deckFilePath(root: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const parts = decoded.split(/[\\/]+/).filter(Boolean);
  if (parts.some((p) => p === '..' || p.startsWith('.'))) return null;
  const base = resolve(root);
  const file = resolve(base, ...parts);
  return file === base || file.startsWith(base + sep) ? file : null;
}

