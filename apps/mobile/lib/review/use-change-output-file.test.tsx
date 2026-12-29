/**
 * What the change output sheet draws and what it refuses, by platform: Android's
 * WebView stays blank, with no error, on a page that carries more than about
 * 10 MB, so the read says `tooLarge` and hands over no bytes.
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';
import type { LoadedOutputFile } from './use-change-output-file';

const platform = { OS: 'ios' };
let fileSize = 0;
mock.module('react-native', () => ({ Platform: platform }));
mock.module('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  EncodingType: { Base64: 'base64' },
  makeDirectoryAsync: async () => {},
  writeAsStringAsync: async () => {},
}));
mock.module('@kortix/sdk', () => ({ fetchWorkspaceFileRaw: async () => ({ size: fileSize }) }));
mock.module('@/lib/files/hooks', () => ({ blobToDataURL: async () => 'data:;base64,AAAA' }));
mock.module('@/lib/projects/hooks', () => ({ projectKeys: {} }));

let useChangeOutputFile: typeof import('./use-change-output-file').useChangeOutputFile;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ useChangeOutputFile } = await import('./use-change-output-file'));
});

let tree: ReactTestRenderer | undefined;
const client = new QueryClient();
afterEach(async () => {
  await act(async () => tree?.unmount());
  client.clear();
});

async function read(path: string): Promise<LoadedOutputFile | undefined> {
  let file: LoadedOutputFile | undefined;
  function Probe() {
    file = useChangeOutputFile('synthetic', path, 'head').data;
    return null;
  }
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  // React Query hands the result over on a 0 ms timer.
  await act(async () => {
    while (!file) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return file;
}

test.each([
  ['android', 9, 'report.pdf', false],
  ['android', 12, 'report.pdf', true],
  ['android', 12, 'brief.docx', true],
  ['android', 12, 'forecast.xlsx', true],
  ['android', 12, 'photo.png', true],
  ['ios', 12, 'photo.png', false],
  ['ios', 12, 'report.pdf', false],
  ['ios', 16, 'photo.png', true],
])('%s: a %d MB %s is too large: %p', async (os, megabytes, path, tooLarge) => {
  platform.OS = os;
  fileSize = megabytes * 1024 * 1024;
  const file = await read(path);
  expect(file?.tooLarge).toBe(tooLarge);
  if (tooLarge) expect(file?.dataUrl).toBeNull();
  // The cache copy stays for Download and Share.
  expect(file?.uri).toBe(`file:///cache/review-outputs/head/${path}`);
});
