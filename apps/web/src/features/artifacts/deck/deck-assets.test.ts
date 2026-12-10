import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import {
  assetPath,
  checkFile,
  createAssetUploads,
  fitSize,
  IMAGE_MAX_BYTES,
  isAssetFailure,
  placeBox,
  referencedAssets,
  sanitizeSvg,
  sha8,
  slugName,
  toBase64,
  VIDEO_MAX_BYTES,
} from './deck-assets';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  for (const key of ['DOMParser', 'XMLSerializer'] as const)
    Object.defineProperty(globalThis, key, {
      value: win[key],
      configurable: true,
      writable: true,
    });
});

const bytes = (s: string) => new TextEncoder().encode(s);

describe('sha8', () => {
  test('is the first 8 hex chars of the SHA-256 of the bytes', async () => {
    // sha256("abc") = ba7816bf8f01cfea…
    expect(await sha8(bytes('abc'))).toBe('ba7816bf');
  });
  test('the same bytes give the same hash, other bytes another', async () => {
    expect(await sha8(bytes('one'))).toBe(await sha8(bytes('one')));
    expect(await sha8(bytes('one'))).not.toBe(await sha8(bytes('two')));
  });
});

describe('slugName and assetPath', () => {
  test('lower case, dashes, no extension', () => {
    expect(slugName('My Photo (final).PNG')).toBe('my-photo-final');
    expect(slugName('  Über straße.jpg')).toBe('uber-strasse');
  });
  test('falls back to "file" and caps the length at 40', () => {
    expect(slugName('.png')).toBe('file');
    expect(slugName('日本.png')).toBe('file');
    expect(slugName(`${'a'.repeat(80)}.png`)).toHaveLength(40);
  });
  test('assets/<sha8>-<slug>.<ext>', () => {
    expect(assetPath('ba7816bf', 'Team Photo.JPEG', 'jpg')).toBe('assets/ba7816bf-team-photo.jpg');
  });
});

describe('checkFile', () => {
  const f = (name: string, type: string, size: number) => ({ name, type, size });
  test('accepts the image types up to 10 MB', () => {
    for (const [name, type, ext] of [
      ['a.png', 'image/png', 'png'],
      ['a.jpg', 'image/jpeg', 'jpg'],
      ['a.gif', 'image/gif', 'gif'],
      ['a.webp', 'image/webp', 'webp'],
      ['a.svg', 'image/svg+xml', 'svg'],
    ])
      expect(checkFile(f(name, type, 100), 'image')).toEqual({ ok: true, ext });
    expect(checkFile(f('a.png', 'image/png', IMAGE_MAX_BYTES), 'image').ok).toBe(true);
  });
  test('an empty type reads the extension', () => {
    expect(checkFile(f('a.webp', '', 100), 'image')).toEqual({ ok: true, ext: 'webp' });
  });
  test('refuses an empty file, a big file and another type', () => {
    expect(checkFile(f('a.png', 'image/png', 0), 'image')).toEqual({ ok: false, reason: 'empty' });
    expect(checkFile(f('a.png', 'image/png', IMAGE_MAX_BYTES + 1), 'image')).toEqual({
      ok: false,
      reason: 'size',
    });
    expect(checkFile(f('a.bmp', 'image/bmp', 10), 'image')).toEqual({ ok: false, reason: 'type' });
    expect(checkFile(f('a.mp4', 'video/mp4', 10), 'image')).toEqual({ ok: false, reason: 'type' });
  });
  test('videos: mp4 and webm up to the per-file limit', () => {
    expect(checkFile(f('a.mp4', 'video/mp4', 10), 'video')).toEqual({ ok: true, ext: 'mp4' });
    expect(checkFile(f('a.webm', 'video/webm', 10), 'video')).toEqual({ ok: true, ext: 'webm' });
    expect(checkFile(f('a.mov', 'video/quicktime', 10), 'video').ok).toBe(false);
    expect(checkFile(f('a.mp4', 'video/mp4', VIDEO_MAX_BYTES + 1), 'video')).toEqual({
      ok: false,
      reason: 'size',
    });
  });
});

describe('fitSize and placeBox', () => {
  test('keeps the aspect and fits inside 60% of the slide (1152 × 648)', () => {
    expect(fitSize({ w: 4000, h: 3000 })).toEqual({ w: 864, h: 648 });
    expect(fitSize({ w: 3000, h: 1000 })).toEqual({ w: 1152, h: 384 });
  });
  test('a small image keeps its natural size', () => {
    expect(fitSize({ w: 300, h: 200 })).toEqual({ w: 300, h: 200 });
  });
  test('no size (an SVG without width/height) gets a 4:3 default', () => {
    expect(fitSize({ w: 0, h: 0 })).toEqual({ w: 800, h: 600 });
  });
  test('centered on the slide, or centered on a point and kept on the slide', () => {
    expect(placeBox({ w: 800, h: 600 })).toEqual({ x: 560, y: 240, w: 800, h: 600, rotate: 0 });
    expect(placeBox({ w: 200, h: 100 }, { x: 500, y: 500 })).toEqual({
      x: 400,
      y: 450,
      w: 200,
      h: 100,
      rotate: 0,
    });
    expect(placeBox({ w: 200, h: 100 }, { x: 1900, y: 10 })).toEqual({
      x: 1720,
      y: 0,
      w: 200,
      h: 100,
      rotate: 0,
    });
  });
});

describe('sanitizeSvg', () => {
  test('drops scripts, foreignObject, event attributes and script URLs', () => {
    const out = sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10" onload="alert(1)">
        <script>alert(2)</script>
        <foreignObject><div>x</div></foreignObject>
        <a xlink:href="javascript:alert(3)"><rect width="10" height="10" onclick="x()" fill="red"/></a>
        <a href="javascript:alert(4)"><circle r="2"/></a>
        <set attributeName="href" to="javascript:alert(5)"/>
        <image href="data:text/html,%3Cscript%3Ex%3C/script%3E"/>
      </svg>`,
    )!;
    expect(out).toContain('<rect');
    expect(out).toContain('fill="red"');
    for (const bad of ['<script', 'foreignObject', 'onload', 'onclick', 'javascript:', '<set', 'data:text/html'])
      expect(out).not.toContain(bad);
  });
  test('refuses text that is not an SVG document', () => {
    expect(sanitizeSvg('<html><body>hi</body></html>')).toBeNull();
    expect(sanitizeSvg('not xml at all <')).toBeNull();
  });
});

describe('uploads', () => {
  test('a pending asset goes with the save only while the deck uses it', () => {
    const u = createAssetUploads();
    u.add('assets/aa-one.png', bytes('one'));
    u.add('assets/bb-two.png', bytes('two'));
    const files = u.filesFor('<img src="assets/aa-one.png">');
    expect(Object.keys(files)).toEqual(['assets/aa-one.png']);
    expect(files['assets/aa-one.png'].content_base64).toBe(toBase64(bytes('one')));
  });
  test('after a save the asset is uploaded: never sent again, still known', () => {
    const u = createAssetUploads();
    u.add('assets/aa-one.png', bytes('one'));
    u.done(['assets/aa-one.png']);
    expect(u.filesFor('<img src="assets/aa-one.png">')).toEqual({});
    expect(u.has('assets/aa-one.png')).toBe(true);
  });
  test('dedup: a path the artifact has already is not added', () => {
    const u = createAssetUploads(['assets/aa-one.png']);
    expect(u.add('assets/aa-one.png', bytes('one'))).toBe(false);
    expect(u.filesFor('<img src="assets/aa-one.png">')).toEqual({});
    expect(u.add('assets/cc-new.png', bytes('new'))).toBe(true);
    expect(u.add('assets/cc-new.png', bytes('new'))).toBe(false);
  });
  test('a failed asset leaves the pending set', () => {
    const u = createAssetUploads();
    u.add('assets/aa-one.png', bytes('one'));
    u.fail(['assets/aa-one.png']);
    expect(u.has('assets/aa-one.png')).toBe(false);
    expect(u.filesFor('<img src="assets/aa-one.png">')).toEqual({});
  });
  test('referencedAssets finds paths in src, poster and data-src', () => {
    const html = '<video src="assets/a.mp4" poster="assets/p.jpg"></video><img src="assets/x.png">';
    expect(referencedAssets(html, ['assets/a.mp4', 'assets/p.jpg', 'assets/zz.png'])).toEqual([
      'assets/a.mp4',
      'assets/p.jpg',
    ]);
  });
  test('toBase64 handles bytes over 64 KiB', () => {
    const big = new Uint8Array(200_000).map((_, i) => i % 251);
    expect(Buffer.from(toBase64(big), 'base64').equals(Buffer.from(big))).toBe(true);
  });
});

describe('isAssetFailure', () => {
  test('a refusal the retry cannot fix (400, 413, 415, 422, 507)', () => {
    for (const status of [400, 413, 415, 422, 507]) expect(isAssetFailure({ status })).toBe(true);
  });
  test('a conflict, a server error or a network error is retried', () => {
    for (const err of [{ status: 409 }, { status: 500 }, { status: 503 }, new Error('net'), null])
      expect(isAssetFailure(err)).toBe(false);
  });
});
