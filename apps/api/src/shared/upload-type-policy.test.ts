import { describe, expect, test } from 'bun:test';
import {
  BLOCKED_EXTENSIONS,
  UPLOAD_SNIFF_BYTES,
  UPLOAD_TYPES,
  assertUploadType,
  checkUploadName,
  checkUploadType,
  readUploadHead,
  uploadExtension,
} from './upload-type-policy';

const text = (value: string) => new TextEncoder().encode(value);
const bin = (...parts: Array<number[] | string | Uint8Array>) => {
  const chunks = parts.map((part) => (typeof part === 'string' ? text(part) : part instanceof Uint8Array ? part : new Uint8Array(part)));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
};
const pad = (head: Uint8Array, size: number) => {
  const out = new Uint8Array(Math.max(size, head.length));
  out.set(head);
  return out;
};

// Synthetic file starts: only the bytes each format check reads.
const PNG = pad(bin([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], 'IHDR'), 64);
const JPEG = pad(bin([0xff, 0xd8, 0xff, 0xe0, 0, 16], 'JFIF'), 64);
const GIF = pad(bin('GIF89a', [1, 0, 1, 0]), 64);
const PDF = bin('%PDF-1.7\n%', [0xe2, 0xe3, 0xcf, 0xd3], '\n1 0 obj\n');
const ZIP = pad(bin([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0], '[Content_Types].xml'), 64);
const ELF = pad(bin([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), 64);
const MACHO = pad(bin([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]), 64);
const MACHO_FAT = pad(bin([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]), 64);
const JAVA_CLASS = pad(bin([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61]), 64);
const WASM = bin([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const ID3_MP3 = pad(bin('ID3', [4, 0, 0, 0, 0, 0, 0]), 64);
const MP4 = pad(bin([0, 0, 0, 0x20], 'ftypisom', [0, 0, 2, 0], 'isomiso2avc1mp41'), 64);
const MOV = pad(bin([0, 0, 0, 0x14], 'ftypqt  ', [0, 0, 2, 0]), 64);
const HEIC = pad(bin([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0], 'mif1heic'), 64);
const WAV = pad(bin('RIFF', [0x24, 0, 0, 0], 'WAVEfmt '), 64);
const SQLITE = pad(bin('SQLite format 3', [0]), 100);
const SEVEN_ZIP = pad(bin([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4]), 32);
const GZIP = pad(bin([0x1f, 0x8b, 0x08, 0]), 32);
const WOFF2 = pad(bin('wOF2', [0, 1, 0, 0]), 48);

/** A PE file: DOS header whose e_lfanew (0x3c) points at "PE\0\0". */
function pe(): Uint8Array {
  const out = new Uint8Array(0x100);
  out.set(text('MZ'), 0);
  out[0x3c] = 0x80;
  out.set([0x50, 0x45, 0, 0], 0x80);
  return out;
}

/** An OLE compound file whose root directory entry carries `clsid` (sector size 512, directory in sector 0). */
function cfb(clsid: number[] = new Array(16).fill(0)): Uint8Array {
  const out = new Uint8Array(1024);
  out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  out[0x1e] = 9;
  out.set(text('R\0o\0o\0t\0 \0E\0n\0t\0r\0y\0'), 512);
  out.set(clsid, 512 + 0x50);
  return out;
}
const MSI_CLSID = [0x84, 0x10, 0x0c, 0x00, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46];

/** A ustar tar header for one file. */
function tar(): Uint8Array {
  const out = new Uint8Array(512);
  out.set(text('notes.txt'), 0);
  out.set(text('ustar\x0000'), 257);
  return out;
}

const verdict = (filename: string, head: Uint8Array, mime?: string) => checkUploadType({ filename, mime: mime ?? null, head });

describe('programs and installers are refused', () => {
  test.each([
    ['setup.exe', 'text content does not matter'],
    ['installer.msi', 'x'],
    ['Kortix.dmg', 'x'],
    ['package.pkg', 'x'],
    ['app.apk', 'x'],
    ['tool.jar', 'x'],
    ['script.vbs', 'MsgBox "hi"'],
    ['shortcut.lnk', 'x'],
    ['payload.hta', '<html>'],
    ['invoice.pdf.exe', '%PDF-1.7'],
    ['evil.exe.', 'x'],
    ['evil.exe  ', 'x'],
    ['EVIL.EXE', 'x'],
    ['module.wasm', 'x'],
  ])('%s by its extension', (filename, body) => {
    const result = verdict(filename, text(body));
    expect(result).toMatchObject({ ok: false, code: 'upload_type_blocked' });
  });

  test('a declared program MIME type, whatever the name', () => {
    expect(verdict('report.txt', text('hello'), 'application/x-msdownload')).toMatchObject({ ok: false, code: 'upload_type_blocked', reason: 'mime:application/x-msdownload' });
    expect(verdict('app', text('hello'), 'application/vnd.android.package-archive; charset=binary')).toMatchObject({ ok: false, code: 'upload_type_blocked' });
  });

  test.each([
    ['photo.png', ELF, 'content:elf'],
    ['report.pdf', pe(), 'content:windows-pe'],
    ['notes.txt', pad(bin('MZ', [0x90, 0, 3, 0]), 64), 'content:dos-executable'],
    ['image.jpg', MACHO, 'content:mach-o'],
    ['archive.zip', MACHO_FAT, 'content:mach-o-universal'],
    ['Main.txt', JAVA_CLASS, 'content:java-class'],
    ['data.bin', WASM, 'content:webassembly'],
    ['letter.doc', cfb(MSI_CLSID), 'content:windows-installer'],
    ['lib.zip', bin('!<arch>\ndebian-binary   '), 'content:ar-archive'],
    ['tool.tar', pad(bin([0xed, 0xab, 0xee, 0xdb, 3, 0]), 96), 'content:rpm-package'],
    ['bundle.zip', pad(bin('xar!', [0, 0x1c, 0, 1]), 32), 'content:xar-package'],
    ['setup.zip', pad(bin('MSCF', [0, 0, 0, 0]), 32), 'content:windows-cabinet'],
    ['link.txt', pad(bin([0x4c, 0, 0, 0, 0x01, 0x14, 0x02, 0x00]), 76), 'content:windows-shortcut'],
    ['ext.zip', pad(bin('Cr24', [3, 0, 0, 0]), 16), 'content:browser-extension'],
    ['program', ELF, 'content:elf'],
  ])('%s whose bytes are a program', (filename, head, reason) => {
    expect(verdict(filename, head)).toMatchObject({ ok: false, code: 'upload_type_blocked', reason });
  });

  test('text that starts with the letters of a program magic is not a program', () => {
    expect(verdict('notes.txt', text('MZ was the first header we read.'))).toMatchObject({ ok: true, mime: 'text/plain' });
    expect(verdict('notes.md', text('xar! is a format'))).toMatchObject({ ok: true, mime: 'text/markdown' });
  });

  test('a legacy Office file is an OLE compound file without the installer CLSID', () => {
    expect(verdict('letter.doc', cfb())).toMatchObject({ ok: true, mime: 'application/msword' });
    expect(verdict('sheet.xls', cfb())).toMatchObject({ ok: true, mime: 'application/vnd.ms-excel' });
  });

  test('every blocked extension is refused and none is also allowed', () => {
    const allowed = new Set(UPLOAD_TYPES.flatMap((entry) => entry.extensions));
    for (const ext of BLOCKED_EXTENSIONS) {
      expect(allowed.has(ext)).toBe(false);
      expect(verdict(`file.${ext}`, text('x'))).toMatchObject({ ok: false, code: 'upload_type_blocked' });
    }
  });
});

describe('allowlisted types are accepted when the bytes are that type', () => {
  test.each([
    ['photo.png', PNG, 'image/png'],
    ['photo.JPG', JPEG, 'image/jpeg'],
    ['anim.gif', GIF, 'image/gif'],
    ['IMG_0001.HEIC', HEIC, 'image/heic'],
    ['report.pdf', PDF, 'application/pdf'],
    ['memo.docx', ZIP, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['budget.xlsx', ZIP, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['deck.pptx', ZIP, 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['bundle.zip', ZIP, 'application/zip'],
    ['backup.tar', tar(), 'application/x-tar'],
    ['backup.tar.gz', GZIP, 'application/gzip'],
    ['backup.7z', SEVEN_ZIP, 'application/x-7z-compressed'],
    ['song.mp3', ID3_MP3, 'audio/mpeg'],
    ['voice.wav', WAV, 'audio/wav'],
    ['clip.mp4', MP4, 'video/mp4'],
    ['clip.mov', MOV, 'video/quicktime'],
    ['font.woff2', WOFF2, 'font/woff2'],
    ['app.sqlite', SQLITE, 'application/vnd.sqlite3'],
    ['model.onnx', bin([0x08, 0x07, 0x12, 0x04, 0x00]), 'application/octet-stream'],
    ['data.csv', text('name,amount\nA,1\n'), 'text/csv'],
    ['data.json', text('{"a":1}'), 'application/json'],
    ['README.md', text('# Title'), 'text/markdown'],
    ['page.html', text('<!doctype html><script>alert(1)</script>'), 'text/html'],
    ['logo.svg', text('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'],
    ['deploy.sh', text('#!/bin/sh\necho hi\n'), 'text/plain'],
    ['setup.ps1', text('Write-Host "hi"'), 'text/plain'],
    ['build.bat', text('@echo off'), 'text/plain'],
    ['main.py', text('print("hi")'), 'text/plain'],
    ['index.ts', text('export const a = 1;'), 'text/plain'],
    ['empty.txt', new Uint8Array(0), 'text/plain'],
    ['empty.png', new Uint8Array(0), 'image/png'],
  ])('%s', (filename, head, mime) => {
    expect(verdict(filename, head)).toMatchObject({ ok: true, mime });
  });

  test('a file without an allowlisted extension is accepted as plain text when its bytes are text', () => {
    expect(verdict('Dockerfile', text('FROM node:22'))).toMatchObject({ ok: true, mime: 'text/plain', format: 'text' });
    expect(verdict('.env', text('A=1'))).toMatchObject({ ok: true, mime: 'text/plain' });
    expect(verdict('schema.prisma', text('model User {}'))).toMatchObject({ ok: true, mime: 'text/plain' });
  });

  test('a file without an allowlisted extension is accepted as the allowlisted format its bytes are', () => {
    expect(verdict('pasted', PNG)).toMatchObject({ ok: true, mime: 'image/png' });
    expect(verdict('upload.blob', PDF)).toMatchObject({ ok: true, mime: 'application/pdf' });
  });

  test('UTF-16 text with a byte-order mark is text', () => {
    expect(verdict('export.csv', bin([0xff, 0xfe], 'a\0,\0b\0'))).toMatchObject({ ok: true, mime: 'text/csv' });
  });

  test('text that mentions a PDF header after its first byte is still text', () => {
    expect(verdict('notes.md', text('A PDF starts with %PDF-1.7 on its first line.'))).toMatchObject({ ok: true, mime: 'text/markdown' });
  });

  test('a PDF may carry bytes before its header (readers look in the first 1 KiB)', () => {
    expect(verdict('scan.pdf', bin(new Uint8Array(20), PDF))).toMatchObject({ ok: true, mime: 'application/pdf' });
  });
});

describe('the stored type comes from the bytes and the allowlist, never from the client', () => {
  test('the declared Content-Type does not change the accepted type', () => {
    expect(verdict('page.html', text('<html></html>'), 'image/png')).toMatchObject({ ok: true, mime: 'text/html' });
    expect(verdict('index.ts', text('const a = 1'), 'video/mp2t')).toMatchObject({ ok: true, mime: 'text/plain' });
  });

  test('a raster image saved under another image name is kept as the format its bytes are', () => {
    expect(verdict('photo.png', JPEG, 'image/png')).toMatchObject({ ok: true, mime: 'image/jpeg', format: 'jpeg' });
  });

  test('a file without an extension is checked against its declared type', () => {
    expect(verdict('image', PNG, 'image/png')).toMatchObject({ ok: true, mime: 'image/png' });
    expect(verdict('image', text('<html>'), 'image/png')).toMatchObject({ ok: false, code: 'upload_content_mismatch' });
  });
});

describe('content that contradicts the type is refused', () => {
  test.each([
    ['photo.png', PDF],
    ['report.pdf', PNG],
    ['report.pdf', ZIP],
    ['memo.docx', PDF],
    ['data.csv', bin('a,b', [0, 1, 2])],
    ['photo.png', text('<html><script>alert(1)</script></html>')],
    ['notes.txt', PNG],
    ['clip.mp4', PDF],
    ['archive.zip', text('PK but not a zip')],
  ])('%s', (filename, head) => {
    expect(verdict(filename, head)).toMatchObject({ ok: false, code: 'upload_content_mismatch' });
  });

  test('unknown binary content without an allowlisted extension is not allowed', () => {
    expect(verdict('blob.xyz', bin([1, 2, 3, 0, 4]))).toMatchObject({ ok: false, code: 'upload_type_not_allowed' });
    expect(verdict('firmware', bin([0xde, 0xad, 0, 0xbe, 0xef]))).toMatchObject({ ok: false, code: 'upload_type_not_allowed' });
  });
});

describe('helpers', () => {
  test('uploadExtension reads the extension a download would be saved with', () => {
    expect(uploadExtension('a/b/Report.PDF')).toBe('pdf');
    expect(uploadExtension('evil.exe. . ')).toBe('exe');
    expect(uploadExtension('.env')).toBe('');
    expect(uploadExtension('Makefile')).toBe('');
    expect(uploadExtension('backup.tar.gz')).toBe('gz');
  });

  test('checkUploadName refuses on the name or declared type alone and passes anything else', () => {
    expect(checkUploadName({ filename: 'setup.exe' })).toMatchObject({ ok: false, code: 'upload_type_blocked' });
    expect(checkUploadName({ filename: 'x', mime: 'application/x-msi' })).toMatchObject({ ok: false, code: 'upload_type_blocked' });
    expect(checkUploadName({ filename: 'photo.png', mime: 'image/png' })).toBeNull();
  });

  test('assertUploadType throws a 415 with the stable code and message', async () => {
    let thrown: unknown;
    try {
      assertUploadType({ filename: 'photo.png', head: ELF });
    } catch (error) {
      thrown = error;
    }
    const response = (thrown as { getResponse(): Response }).getResponse();
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({
      error: 'Could not upload photo.png. Kortix does not accept programs or installers.',
      message: 'Could not upload photo.png. Kortix does not accept programs or installers.',
      code: 'upload_type_blocked',
    });
  });

  test('readUploadHead returns the first UPLOAD_SNIFF_BYTES of a stream sent in pieces', async () => {
    const piece = new Uint8Array(40 * 1024).fill(7);
    piece[0] = 1;
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 5) return controller.close();
        controller.enqueue(piece.slice());
      },
    });
    const head = await readUploadHead(stream);
    expect(head.byteLength).toBe(UPLOAD_SNIFF_BYTES);
    expect(head[0]).toBe(1);
    expect(head[40 * 1024]).toBe(1);
    expect(pulled).toBeLessThan(5);
    expect((await readUploadHead(new Blob([text('short')]).stream())).byteLength).toBe(5);
  });
});
