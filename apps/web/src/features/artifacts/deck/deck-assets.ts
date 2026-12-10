/**
 * Images and videos a person adds to a deck. Framework-free.
 *
 * An asset is stored in the artifact's folder as `assets/<sha8>-<slug>.<ext>`: the first 8 hex
 * characters of its SHA-256, so the same bytes always get the same path (dedup) and a new file
 * never overwrites another. The asset goes to the server in the same save that writes the
 * element pointing at it (`createAssetUploads().filesFor`): the API writes the assets first,
 * then the entry, so a saved deck never points at a file that is not there yet.
 */
import type { ElementBox } from './deck-model';
import { isScriptUrl } from './deck-sanitize';
import { SLIDE_H, SLIDE_W } from './deck-view';

export type AssetKind = 'image' | 'video';

const TYPES: Record<AssetKind, Record<string, string>> = {
  image: {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
  },
  video: { 'video/mp4': 'mp4', 'video/webm': 'webm' },
};

const EXTENSIONS: Record<AssetKind, Record<string, string>> = {
  image: { png: 'png', jpg: 'jpg', jpeg: 'jpg', gif: 'gif', webp: 'webp', svg: 'svg' },
  video: { mp4: 'mp4', webm: 'webm' },
};

/** The `accept` attribute of the file pickers. */
export const ACCEPT: Record<AssetKind, string> = {
  image: '.png,.jpg,.jpeg,.gif,.webp,.svg,image/png,image/jpeg,image/gif,image/webp,image/svg+xml',
  video: '.mp4,.webm,video/mp4,video/webm',
};

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** The API takes at most 16 MB per file (`MAX_FILE_BYTES` in the artifacts service). */
export const VIDEO_MAX_BYTES = 16 * 1024 * 1024;
const MAX: Record<AssetKind, number> = { image: IMAGE_MAX_BYTES, video: VIDEO_MAX_BYTES };

export type FileCheck = { ok: true; ext: string } | { ok: false; reason: 'empty' | 'type' | 'size' };

/** Whether a picked, dropped or pasted file can be added as `kind`, and its extension. */
export function checkFile(
  file: { name: string; type: string; size: number },
  kind: AssetKind,
): FileCheck {
  const fromName = file.name.split('.').pop()?.toLowerCase() ?? '';
  const ext = (file.type ? TYPES[kind][file.type.toLowerCase()] : undefined) ?? (
    file.type ? undefined : EXTENSIONS[kind][fromName]
  );
  if (!ext) return { ok: false, reason: 'type' };
  if (file.size <= 0) return { ok: false, reason: 'empty' };
  if (file.size > MAX[kind]) return { ok: false, reason: 'size' };
  return { ok: true, ext };
}

/** The first 8 hex characters of the SHA-256 of `bytes`. */
export async function sha8(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return [...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A file name as a path segment: no extension, lower case ASCII, dashes, at most 40 chars. */
export function slugName(name: string): string {
  const base = name.trim().replace(/\.[^./\\]*$/, '');
  const slug = base
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || 'file';
}

export function assetPath(hash: string, name: string, ext: string): string {
  return `assets/${hash}-${slugName(name)}.${ext}`;
}

/** A new image or video fits inside 60% of the slide. */
export const FIT_BOUNDS = { w: Math.round(SLIDE_W * 0.6), h: Math.round(SLIDE_H * 0.6) };

/**
 * The size of a new image: its natural aspect, inside `bounds`, never larger than its natural
 * size. No natural size (an SVG without width and height): 800 × 600.
 */
export function fitSize(
  natural: { w: number; h: number },
  bounds: { w: number; h: number } = FIT_BOUNDS,
): { w: number; h: number } {
  if (!(natural.w > 0 && natural.h > 0)) return { w: 800, h: 600 };
  const k = Math.min(1, bounds.w / natural.w, bounds.h / natural.h);
  return { w: Math.round(natural.w * k), h: Math.round(natural.h * k) };
}

/** A box of `size` centered on the slide, or centered on `at` and kept on the slide. */
export function placeBox(size: { w: number; h: number }, at?: { x: number; y: number }): ElementBox {
  const cx = at ? at.x : SLIDE_W / 2;
  const cy = at ? at.y : SLIDE_H / 2;
  const clamp = (v: number, max: number) => Math.max(0, Math.min(Math.round(v), Math.max(0, max)));
  return {
    x: clamp(cx - size.w / 2, SLIDE_W - size.w),
    y: clamp(cy - size.h / 2, SLIDE_H - size.h),
    w: size.w,
    h: size.h,
    rotate: 0,
  };
}

const SVG_BLOCKED = 'script, foreignObject, iframe, object, embed, audio, video, handler, listener';

/**
 * An uploaded SVG without anything that runs: no `<script>`, no `<foreignObject>` (HTML inside
 * an SVG), no `on*` attribute, no script URL, no animation that rewrites an href. Null when the
 * text is not an SVG document.
 */
export function sanitizeSvg(text: string): string | null {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  } catch {
    return null;
  }
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return null;
  for (const el of [...root.querySelectorAll(SVG_BLOCKED)]) el.remove();
  for (const el of [root, ...root.querySelectorAll('*')]) {
    const tag = el.localName.toLowerCase();
    if ((tag === 'set' || tag === 'animate') && /href$/i.test(el.getAttribute('attributeName') ?? '')) {
      el.remove();
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || (/(^|:)href$|^src$/.test(name) && isScriptUrl(attr.value)))
        el.removeAttribute(attr.name);
    }
  }
  return new XMLSerializer().serializeToString(root);
}

/** Bytes as base64 (the API's `content_base64`), in chunks so large files do not overflow the stack. */
export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK)
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}

/** The paths of `paths` that `html` points at (in `src`, `poster`, `data-src` or `url()`). */
export function referencedAssets(html: string, paths: Iterable<string>): string[] {
  return [...paths].filter((p) => html.includes(`"${p}"`) || html.includes(`(${p})`));
}

/**
 * A save refusal that a retry cannot fix: a bad file, too large, or the project's Files is
 * full. The saver retries anything else (a conflict has its own path).
 */
export function isAssetFailure(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  return status === 400 || status === 413 || status === 415 || status === 422 || status === 507;
}

export interface AssetUploads {
  /** Queue an asset for the next save. False when the artifact has that path already (dedup). */
  add(path: string, bytes: Uint8Array): boolean;
  /** The path is in the artifact or on its way there. */
  has(path: string): boolean;
  /** The pending assets `html` points at, as save files. */
  filesFor(html: string): Record<string, { content_base64: string }>;
  /** These assets were saved. */
  done(paths: string[]): void;
  /** These assets were refused: they leave the queue. */
  fail(paths: string[]): void;
  /** The paths waiting for a save. */
  pending(): string[];
}

/** One editor's asset queue. `existing`: the paths the artifact has already. */
export function createAssetUploads(existing: Iterable<string> = []): AssetUploads {
  const saved = new Set(existing);
  const queue = new Map<string, Uint8Array>();
  return {
    add(path, bytes) {
      if (saved.has(path) || queue.has(path)) return false;
      queue.set(path, bytes);
      return true;
    },
    has: (path) => saved.has(path) || queue.has(path),
    filesFor(html) {
      const files: Record<string, { content_base64: string }> = {};
      for (const path of referencedAssets(html, queue.keys()))
        files[path] = { content_base64: toBase64(queue.get(path)!) };
      return files;
    },
    done(paths) {
      for (const p of paths) {
        queue.delete(p);
        saved.add(p);
      }
    },
    fail(paths) {
      for (const p of paths) queue.delete(p);
    },
    pending: () => [...queue.keys()],
  };
}
