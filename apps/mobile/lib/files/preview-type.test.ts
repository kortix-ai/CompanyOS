import { describe, expect, test } from 'bun:test';

import { FilePreviewType, getFilePreviewType, previewFetchKind, previewReadsFromFile } from './preview-type';

describe('previewReadsFromFile', () => {
  test('images read from a cache file on both platforms', () => {
    expect(previewReadsFromFile(FilePreviewType.IMAGE, 'ios')).toBe(true);
    expect(previewReadsFromFile(FilePreviewType.IMAGE, 'android')).toBe(true);
  });

  test('video and audio are their own types, and read from a cache file on both platforms', () => {
    for (const name of ['a.mp4', 'a.MOV', 'a.webm', 'a.m4v', 'a.mkv']) expect(getFilePreviewType(name)).toBe(FilePreviewType.VIDEO);
    for (const name of ['a.mp3', 'a.wav', 'a.m4a', 'a.ogg', 'a.flac']) expect(getFilePreviewType(name)).toBe(FilePreviewType.AUDIO);
    for (const type of [FilePreviewType.VIDEO, FilePreviewType.AUDIO]) {
      expect(previewFetchKind(type)).toBe('blob');
      expect(previewReadsFromFile(type, 'ios')).toBe(true);
      expect(previewReadsFromFile(type, 'android')).toBe(true);
    }
  });

  test('TIFF and AVIF are images, as on web', () => {
    for (const name of ['a.tif', 'a.TIFF', 'a.avif']) expect(getFilePreviewType(name)).toBe(FilePreviewType.IMAGE);
  });

  test('a PDF reads from a file on iOS only (Android renders through pdf.js)', () => {
    expect(previewReadsFromFile(FilePreviewType.PDF, 'ios')).toBe(true);
    expect(previewReadsFromFile(FilePreviewType.PDF, 'android')).toBe(false);
  });

  test('DOCX and every non-blob type keep their current read', () => {
    expect(previewReadsFromFile(FilePreviewType.DOCX, 'ios')).toBe(false);
    expect(previewReadsFromFile(FilePreviewType.TEXT, 'ios')).toBe(false);
    for (const type of Object.values(FilePreviewType)) {
      if (previewReadsFromFile(type, 'ios')) expect(previewFetchKind(type)).toBe('blob');
    }
  });
});
