/**
 * The Paste source: the clipboard's image becomes a cache PNG and goes to
 * `onPick` as a picked photo does; an empty clipboard is a toast, not a file.
 * A large picked photo is scaled down to 2048 px before `onPick`; a GIF, a
 * small image or a manipulator failure keeps the original.
 * Every native module is a stub.
 */
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let clipboardImage: { data: string } | null = null;
const writes: Array<{ uri: string; data: string; encoding: string }> = [];
const toastErrors: string[] = [];

mock.module('expo-clipboard', () => ({ getImageAsync: async () => clipboardImage }));
mock.module('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///synthetic/cache/',
  EncodingType: { Base64: 'base64' },
  writeAsStringAsync: async (uri: string, data: string, options: { encoding: string }) => {
    writes.push({ uri, data, encoding: options.encoding });
  },
}));
/** Every resize the manipulator ran: the source, the size, and the save options. */
const manipulations: Array<{ uri: string; resize: unknown; save: unknown }> = [];
let manipulatorFails = false;
mock.module('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg', PNG: 'png', WEBP: 'webp' },
  ImageManipulator: {
    manipulate: (uri: string) => ({
      resize: (resize: { width?: number; height?: number }) => ({
        release: () => {},
        renderAsync: async () => {
          if (manipulatorFails) throw new Error('decode failed');
          return {
            release: () => {},
            saveAsync: async (save: { format: string }) => {
              manipulations.push({ uri, resize, save });
              return { uri: `file:///synthetic/cache/scaled.${save.format === 'png' ? 'png' : 'jpg'}`, width: resize.width ?? 1536, height: resize.height ?? 1536 };
            },
          };
        },
      }),
    }),
  },
}));
let libraryAssets: Array<Record<string, unknown>> = [];
mock.module('expo-image-picker', () => ({
  launchImageLibraryAsync: async () => ({ canceled: false, assets: libraryAssets }),
}));
mock.module('@/lib/logger', () => ({ log: { warn: () => {}, error: () => {}, info: () => {} } }));
mock.module('expo-document-picker', () => ({}));
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({ error: (message: string) => toastErrors.push(message) }),
}));

let useAttachmentPicker: typeof import('./useAttachmentPicker').useAttachmentPicker;
beforeAll(async () => {
  ({ useAttachmentPicker } = await import('./useAttachmentPicker'));
});
beforeEach(() => {
  manipulations.length = 0;
  manipulatorFails = false;
  libraryAssets = [];
  clipboardImage = null;
  writes.length = 0;
  toastErrors.length = 0;
});

async function pick(source: 'paste' | 'photos') {
  const picked: unknown[][] = [];
  let open: ((source: 'paste' | 'photos') => void) | undefined;
  function Probe() {
    open = useAttachmentPicker((files) => picked.push(files), () => {});
    return null;
  }
  await act(async () => {
    create(<Probe />);
  });
  await act(async () => {
    open!(source);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
  return picked;
}
const paste = () => pick('paste');

test('a copied image attaches as a PNG file from the cache directory', async () => {
  clipboardImage = { data: 'data:image/png;base64,iVBORw0KGgo=' };
  const picked = await paste();
  expect(writes).toHaveLength(1);
  expect(writes[0]!.data).toBe('iVBORw0KGgo=');
  expect(writes[0]!.encoding).toBe('base64');
  expect(writes[0]!.uri).toMatch(/^file:\/\/\/synthetic\/cache\/pasted_\d+\.png$/);
  expect(picked).toEqual([
    [{ uri: writes[0]!.uri, name: writes[0]!.uri.split('/').pop(), mimeType: 'image/png', size: undefined, isImage: true }],
  ]);
  expect(toastErrors).toEqual([]);
});

test('an empty clipboard attaches nothing and says so', async () => {
  const picked = await paste();
  expect(picked).toEqual([]);
  expect(writes).toEqual([]);
  expect(toastErrors).toEqual(['Unable to paste the image. Copy it again, then try again.']);
});

test('a large photo uploads scaled to 2048 px on its long edge as JPEG; small and GIF photos stay as they are', async () => {
  libraryAssets = [
    { uri: 'file:///picked/IMG_1.HEIC', fileName: 'IMG_1.HEIC', mimeType: 'image/heic', width: 4032, height: 3024, fileSize: 3_000_000 },
    { uri: 'file:///picked/small.jpg', fileName: 'small.jpg', mimeType: 'image/jpeg', width: 1200, height: 900, fileSize: 200_000 },
    { uri: 'file:///picked/loop.gif', fileName: 'loop.gif', mimeType: 'image/gif', width: 4000, height: 4000, fileSize: 9_000_000 },
  ];
  const picked = await pick('photos');
  expect(manipulations).toEqual([{ uri: 'file:///picked/IMG_1.HEIC', resize: { width: 2048 }, save: { format: 'jpeg', compress: 0.85 } }]);
  // Each photo is handed over as soon as it is ready, in pick order.
  expect(picked).toEqual([
    [{ uri: 'file:///synthetic/cache/scaled.jpg', name: 'IMG_1.jpg', mimeType: 'image/jpeg', size: undefined, isImage: true }],
    [{ uri: 'file:///picked/small.jpg', name: 'small.jpg', mimeType: 'image/jpeg', size: 200_000, isImage: true }],
    [{ uri: 'file:///picked/loop.gif', name: 'loop.gif', mimeType: 'image/gif', size: 9_000_000, isImage: true }],
  ]);
});

test('a large PNG stays PNG (transparency) and a tall image scales by its height', async () => {
  libraryAssets = [{ uri: 'file:///picked/shot.png', fileName: 'shot.png', mimeType: 'image/png', width: 1290, height: 2796 }];
  const picked = await pick('photos');
  expect(manipulations).toEqual([{ uri: 'file:///picked/shot.png', resize: { height: 2048 }, save: { format: 'png' } }]);
  expect(picked[0]).toEqual([{ uri: 'file:///synthetic/cache/scaled.png', name: 'shot.png', mimeType: 'image/png', size: undefined, isImage: true }]);
});

test('a manipulator failure attaches the original photo', async () => {
  manipulatorFails = true;
  libraryAssets = [{ uri: 'file:///picked/big.jpg', fileName: 'big.jpg', mimeType: 'image/jpeg', width: 5000, height: 3000, fileSize: 4_000_000 }];
  const picked = await pick('photos');
  expect(picked).toEqual([[{ uri: 'file:///picked/big.jpg', name: 'big.jpg', mimeType: 'image/jpeg', size: 4_000_000, isImage: true }]]);
  expect(toastErrors).toEqual([]);
});
