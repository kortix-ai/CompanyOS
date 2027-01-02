import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { formatStorageBytes } from '../../drives/drive-storage';
import { rowThumbnailKind } from './drive-row-thumbnail';
import { nextRow } from './drive-rows-view';
import { FileName } from './file-name';

describe('rows of a Drive folder in a panel', () => {
  test('the arrow keys stop at the ends of the list', () => {
    expect(nextRow('ArrowDown', 0, 3)).toBe(1);
    expect(nextRow('ArrowDown', 2, 3)).toBe(2);
    expect(nextRow('ArrowUp', 0, 3)).toBe(0);
    expect(nextRow('Home', 2, 3)).toBe(0);
    expect(nextRow('End', 0, 3)).toBe(2);
    expect(nextRow('Enter', 1, 3)).toBeNull();
  });

  test('only a picture or a video the person may open reads its file', () => {
    expect(rowThumbnailKind({ name: 'cover.png', size: 2000 })).toBe('picture');
    expect(rowThumbnailKind({ name: 'scan.png', size: 50 * 1024 * 1024 })).toBe('glyph');
    expect(rowThumbnailKind({ name: 'teaser.mp4', size: 50 * 1024 * 1024 })).toBe('video');
    expect(rowThumbnailKind({ name: 'plan.md' })).toBe('glyph');
    expect(rowThumbnailKind({ name: 'cover.png', listOnly: true })).toBe('glyph');
  });

  test('a long name keeps its version and extension apart from the part that is cut', () => {
    const html = renderToStaticMarkup(<FileName name="budget-for-the-launch-v3.csv" />);
    expect(html).toContain('<span class="shrink-0">ch-v3.csv</span>');
  });

  test('a small file counts its bytes in the plural', () => {
    expect(formatStorageBytes(32, 'en')).toBe('32 bytes');
    expect(formatStorageBytes(2048, 'en')).toBe('2 kB');
  });
});
