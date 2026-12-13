import { afterAll, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';

import type { FileSource } from './file-source';

/**
 * Which spreadsheet opens editable in the file viewer (KRTX-5748): only an `.xlsx`, only on a host that asks
 * (`editWorkbook`, the artifact editors flag), never read-only, never a drive mount's file. The workbook
 * renderer is stubbed to see what it is handed; Save must write the grid's bytes, untouched, over the file.
 */
type XlsxProps = { fileName: string; onSave?: (bytes: Uint8Array<ArrayBuffer>) => Promise<unknown> };
const xlsx: XlsxProps[] = [];
const csv: string[] = [];
mock.module('../renderers/xlsx/xlsx-renderer', () => ({
  XlsxRenderer: (props: XlsxProps) => {
    xlsx.push(props);
    return null;
  },
}));
mock.module('../renderers/csv/csv-renderer', () => ({
  CsvRenderer: ({ content }: { content: string }) => {
    csv.push(content);
    return null;
  },
}));
const toasts: string[] = [];
mock.module('../../primitives/toast', () => ({
  successToast: () => toasts.push('saved'),
  errorToast: (message: string) => toasts.push(`failed: ${message}`),
}));

const { FileContentRenderer } = await import('./file-content-renderer');
const { FileSourceProvider } = await import('./file-source');

const CSV = 'name,note\n"Doe, Jane",café\n,\n';

function sourceWith(upload: FileSource['upload']): FileSource {
  return {
    id: 'workbook-routing',
    // Text for the CSV only: a workbook is read as bytes.
    useFileContent: (path) => ({
      data: path?.endsWith('.csv') ? { type: 'text', content: CSV } : undefined,
      isLoading: false,
      error: null,
      refetch: async () => undefined,
    }),
    useBinaryBlob: () => ({ blobUrl: 'blob:x', blob: new Blob([new Uint8Array([80, 75, 3, 4])]), isLoading: false, error: null }),
    download: async () => undefined,
    upload,
  };
}

async function open(
  filePath: string,
  props: { editWorkbook?: boolean; readOnly?: boolean } = {},
  upload: FileSource['upload'] = async () => undefined,
) {
  xlsx.length = 0;
  csv.length = 0;
  let view: ReactTestRenderer | null = null;
  await act(async () => {
    view = create(
      <FileSourceProvider value={sourceWith(upload)}>
        <FileContentRenderer filePath={filePath} showHeader={false} {...props} />
      </FileSourceProvider>,
    );
  });
  // The renderers are lazy: let the imports resolve.
  for (let i = 0; i < 5 && xlsx.length === 0 && csv.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
  await act(async () => view?.unmount());
  const workbook = xlsx.at(-1);
  return { workbook, table: csv.at(-1), save: workbook?.onSave ?? (() => Promise.reject(new Error('Not editable'))) };
}

const win = new Window();
const globals: Record<string, unknown> = {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
afterAll(async () => {
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe('spreadsheet editing in the file viewer', () => {
  test('an .xlsx opens editable only when the host asks for it', async () => {
    expect((await open('/workspace/out/budget.xlsx', { editWorkbook: true })).workbook?.onSave).toBeFunction();
    expect((await open('/workspace/out/budget.xlsx')).workbook?.onSave).toBeUndefined();
  });

  test('read-only, an .xls and a drive mount file stay read-only with the flag on', async () => {
    expect((await open('/workspace/out/budget.xlsx', { editWorkbook: true, readOnly: true })).workbook?.onSave).toBeUndefined();
    const xls = await open('/workspace/out/legacy.xls', { editWorkbook: true });
    expect(xls.workbook?.fileName).toBe('legacy.xls');
    expect(xls.workbook?.onSave).toBeUndefined();
    expect((await open('/drives/me/budget.xlsx', { editWorkbook: true })).workbook?.onSave).toBeUndefined();
  });

  test('Save uploads the grid bytes unchanged over the file, as an .xlsx', async () => {
    const uploads: Array<{ file: File | Blob; target?: string }> = [];
    toasts.length = 0;
    const { save } = await open('/workspace/out/budget.xlsx', { editWorkbook: true }, async (file, target) => {
      uploads.push({ file, target });
    });
    const bytes = new Uint8Array([80, 75, 3, 4, 0, 255, 128, 10]);
    await save(bytes);
    expect(uploads).toHaveLength(1);
    const file = uploads[0].file as File;
    expect(file.name).toBe('budget.xlsx');
    expect(file.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(uploads[0].target).toBe('/workspace/out');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(toasts).toEqual(['saved']);
  });

  test('a failed save rejects, so the grid keeps its edits unsaved, and says why', async () => {
    toasts.length = 0;
    const { save } = await open('/workspace/out/budget.xlsx', { editWorkbook: true }, async () => {
      throw new Error('disk full');
    });
    await expect(save(new Uint8Array([1]))).rejects.toThrow('disk full');
    expect(toasts).toEqual(['failed: Failed to save: disk full']);
  });

  test('a CSV keeps the CSV viewer with its text intact, flag or not', async () => {
    const opened = await open('/workspace/out/notes.csv', { editWorkbook: true });
    expect(opened.workbook).toBeUndefined();
    expect(opened.table).toBe(CSV);
  });
});
