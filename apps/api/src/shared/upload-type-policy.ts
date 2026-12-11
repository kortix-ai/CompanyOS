// The one upload type policy (CASA ASVS 5.2.1). Every API route that takes
// file bytes from a person, an agent or a channel calls `checkUploadType` or
// `assertUploadType` before it stores them. The decision has three parts:
//
// 1. Programs and installers are refused, by extension (BLOCKED_EXTENSIONS),
//    by declared MIME type (BLOCKED_MIME_TYPES) and by content: Windows PE and
//    DOS executables, ELF, Mach-O (thin and universal), Java classes,
//    WebAssembly, Windows Installer packages (OLE root CLSID), Debian/ar,
//    RPM, Apple xar (.pkg), Windows cabinets, Windows shortcuts and Chrome
//    extensions (detectProgram).
// 2. The extension (or, without one, the declared MIME type) names an entry
//    of UPLOAD_TYPES. A binary entry accepts only bytes that carry its magic
//    signature; a text entry accepts only text (no NUL byte in the first
//    64 KiB unless a UTF-16/32 byte-order mark says so). A raster image,
//    audio or video file whose bytes are another allowlisted format of the
//    same kind (a JPEG named .png) is accepted as the format its bytes are.
//    Any other contradiction is refused.
// 3. A file whose extension is not in UPLOAD_TYPES is accepted only when its
//    bytes are an allowlisted signature or plain text (source code in any
//    language, Dockerfile, LICENSE). Unknown binary content is refused.
//
// The accepted `mime` comes from the matching entry, never from the client's
// Content-Type. Scripts (.sh, .ps1, .bat, .py) and HTML/SVG are text and are
// accepted: they are documents to read in an agent workspace, the API never
// executes them, and every route that serves stored bytes back sends
// `X-Content-Type-Options: nosniff` with `application/octet-stream` or
// `Content-Disposition: attachment` (and a `sandbox` CSP where the type is
// kept), so a browser never runs them on a Kortix origin.
//
// Refusals answer 415 with a stable `code`: `upload_type_blocked`,
// `upload_content_mismatch` or `upload_type_not_allowed`.

import { HTTPException } from 'hono/http-exception';

/** Bytes of a file's start the content check reads. Callers pass at least this much when the file is longer. */
export const UPLOAD_SNIFF_BYTES = 64 * 1024;

export type UploadCategory =
  | 'image'
  | 'audio'
  | 'video'
  | 'document'
  | 'text'
  | 'data'
  | 'archive'
  | 'font'
  | 'design';

export type UploadRejectionCode = 'upload_type_blocked' | 'upload_content_mismatch' | 'upload_type_not_allowed';

export type UploadTypeVerdict =
  | { ok: true; mime: string; category: UploadCategory; format: string }
  | { ok: false; code: UploadRejectionCode; message: string; reason: string };

// ─── Content signatures ──────────────────────────────────────────────────────

const ascii = (head: Uint8Array, at: number, text: string): boolean => {
  if (head.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (head[at + i] !== text.charCodeAt(i)) return false;
  return true;
};
const bytes = (head: Uint8Array, at: number, values: number[]): boolean => {
  if (head.length < at + values.length) return false;
  for (let i = 0; i < values.length; i++) if (head[at + i] !== values[i]) return false;
  return true;
};
const u16le = (head: Uint8Array, at: number) => head[at]! | (head[at + 1]! << 8);
const u32le = (head: Uint8Array, at: number) => (head[at]! | (head[at + 1]! << 8) | (head[at + 2]! << 16) | (head[at + 3]! << 24)) >>> 0;
const u32be = (head: Uint8Array, at: number) => ((head[at]! << 24) | (head[at + 1]! << 16) | (head[at + 2]! << 8) | head[at + 3]!) >>> 0;

/** ISO base media file (MP4, MOV, HEIF, AVIF, M4A): `ftyp` box first, its major brand after it. */
const ftypBrand = (head: Uint8Array): string | null => (ascii(head, 4, 'ftyp') && head.length >= 12 ? String.fromCharCode(...head.subarray(8, 12)) : null);
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const M4A_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);
/** A QuickTime file without `ftyp` starts with one of these top-level atoms. */
const QT_ATOMS = ['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'];

const riff = (head: Uint8Array, form: string) => ascii(head, 0, 'RIFF') && ascii(head, 8, form);

/** A tar header: `ustar` magic, or a v7 header whose checksum adds up. */
function isTar(head: Uint8Array): boolean {
  if (head.length < 512) return false;
  if (ascii(head, 257, 'ustar')) return true;
  const field = String.fromCharCode(...head.subarray(148, 156)).replace(/[\0 ]+$/, '').trim();
  if (!/^[0-7]{1,7}$/.test(field)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : head[i]!;
  return sum === parseInt(field, 8);
}

interface Signature {
  mime: string;
  category: UploadCategory;
  /** Strong signatures identify a file on their own; weak ones (two bytes, a sync word) only confirm the format the extension names. */
  strong: boolean;
  test: (head: Uint8Array) => boolean;
  /** The stricter test `sniff` uses when the extension does not name this format. */
  sniffTest?: (head: Uint8Array) => boolean;
}

const SIGNATURES = {
  // Images
  png: { mime: 'image/png', category: 'image', strong: true, test: (h) => bytes(h, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  jpeg: { mime: 'image/jpeg', category: 'image', strong: true, test: (h) => bytes(h, 0, [0xff, 0xd8, 0xff]) },
  gif: { mime: 'image/gif', category: 'image', strong: true, test: (h) => ascii(h, 0, 'GIF87a') || ascii(h, 0, 'GIF89a') },
  webp: { mime: 'image/webp', category: 'image', strong: true, test: (h) => riff(h, 'WEBP') },
  bmp: { mime: 'image/bmp', category: 'image', strong: false, test: (h) => ascii(h, 0, 'BM') && h.length >= 26 },
  tiff: { mime: 'image/tiff', category: 'image', strong: true, test: (h) => bytes(h, 0, [0x49, 0x49, 0x2a, 0x00]) || bytes(h, 0, [0x4d, 0x4d, 0x00, 0x2a]) || bytes(h, 0, [0x49, 0x49, 0x2b, 0x00]) || bytes(h, 0, [0x4d, 0x4d, 0x00, 0x2b]) },
  ico: { mime: 'image/x-icon', category: 'image', strong: false, test: (h) => bytes(h, 0, [0x00, 0x00, 0x01, 0x00]) || bytes(h, 0, [0x00, 0x00, 0x02, 0x00]) },
  heif: { mime: 'image/heic', category: 'image', strong: true, test: (h) => HEIF_BRANDS.has(ftypBrand(h) ?? '') },
  avif: { mime: 'image/avif', category: 'image', strong: true, test: (h) => AVIF_BRANDS.has(ftypBrand(h) ?? '') },
  jxl: { mime: 'image/jxl', category: 'image', strong: true, test: (h) => bytes(h, 0, [0xff, 0x0a]) || bytes(h, 0, [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]) },
  jp2: { mime: 'image/jp2', category: 'image', strong: true, test: (h) => bytes(h, 0, [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]) },
  psd: { mime: 'image/vnd.adobe.photoshop', category: 'design', strong: true, test: (h) => ascii(h, 0, '8BPS') },
  // Audio
  mp3: { mime: 'audio/mpeg', category: 'audio', strong: false, test: (h) => (ascii(h, 0, 'ID3') && h.length > 4 && h[3]! >= 2 && h[3]! <= 4) || (h[0] === 0xff && h.length > 1 && (h[1]! & 0xe0) === 0xe0 && (h[1]! & 0x06) !== 0) },
  id3: { mime: 'audio/mpeg', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'ID3') && h.length > 4 && h[3]! >= 2 && h[3]! <= 4 && h[4] === 0 },
  wav: { mime: 'audio/wav', category: 'audio', strong: true, test: (h) => riff(h, 'WAVE') },
  flac: { mime: 'audio/flac', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'fLaC') },
  ogg: { mime: 'audio/ogg', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'OggS') },
  aiff: { mime: 'audio/aiff', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'FORM') && (ascii(h, 8, 'AIFF') || ascii(h, 8, 'AIFC')) },
  amr: { mime: 'audio/amr', category: 'audio', strong: false, test: (h) => ascii(h, 0, '#!AMR') },
  midi: { mime: 'audio/midi', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'MThd') },
  aac: { mime: 'audio/aac', category: 'audio', strong: false, test: (h) => ascii(h, 0, 'ADIF') || (h[0] === 0xff && h.length > 1 && (h[1]! & 0xf6) === 0xf0) },
  caf: { mime: 'audio/x-caf', category: 'audio', strong: true, test: (h) => ascii(h, 0, 'caff') },
  m4a: { mime: 'audio/mp4', category: 'audio', strong: true, test: (h) => M4A_BRANDS.has(ftypBrand(h) ?? '') },
  wma: { mime: 'audio/x-ms-wma', category: 'audio', strong: false, test: (h) => bytes(h, 0, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]) },
  // Video
  mp4: {
    mime: 'video/mp4',
    category: 'video',
    strong: true,
    test: (h) => {
      const brand = ftypBrand(h);
      return brand !== null && !HEIF_BRANDS.has(brand) && !AVIF_BRANDS.has(brand) && !M4A_BRANDS.has(brand) && brand !== 'qt  ';
    },
  },
  mov: { mime: 'video/quicktime', category: 'video', strong: true, test: (h) => ftypBrand(h) === 'qt  ' || QT_ATOMS.some((atom) => ascii(h, 4, atom)) },
  matroska: { mime: 'video/webm', category: 'video', strong: true, test: (h) => bytes(h, 0, [0x1a, 0x45, 0xdf, 0xa3]) },
  avi: { mime: 'video/x-msvideo', category: 'video', strong: true, test: (h) => riff(h, 'AVI ') },
  asf: { mime: 'video/x-ms-asf', category: 'video', strong: true, test: (h) => bytes(h, 0, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]) },
  flv: { mime: 'video/x-flv', category: 'video', strong: true, test: (h) => ascii(h, 0, 'FLV') && h[3] === 0x01 },
  mpeg: { mime: 'video/mpeg', category: 'video', strong: true, test: (h) => bytes(h, 0, [0x00, 0x00, 0x01, 0xba]) || bytes(h, 0, [0x00, 0x00, 0x01, 0xb3]) },
  mpegts: { mime: 'video/mp2t', category: 'video', strong: false, test: (h) => h[0] === 0x47 && (h.length < 189 || h[188] === 0x47) },
  // Documents
  // A reader accepts the header anywhere in the first 1 KiB; a file not named .pdf counts as one only when it starts with it.
  pdf: { mime: 'application/pdf', category: 'document', strong: true, test: (h) => indexOfAscii(h.subarray(0, 1024), '%PDF-') >= 0, sniffTest: (h) => ascii(h, 0, '%PDF-') },
  postscript: { mime: 'application/postscript', category: 'document', strong: false, test: (h) => ascii(h, 0, '%!PS') || bytes(h, 0, [0xc5, 0xd0, 0xd3, 0xc6]) },
  /** OLE compound file: legacy Office (.doc, .xls, .ppt), Outlook .msg, Visio .vsd. A Windows Installer package is one too: detectProgram refuses it first. */
  cfb: { mime: 'application/x-cfb', category: 'document', strong: true, test: (h) => bytes(h, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) },
  // Archives (and the ZIP container of OOXML, OpenDocument, EPUB, Sketch, XD, NumPy .npz)
  zip: { mime: 'application/zip', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x50, 0x4b, 0x03, 0x04]) || bytes(h, 0, [0x50, 0x4b, 0x05, 0x06]) || bytes(h, 0, [0x50, 0x4b, 0x07, 0x08]) },
  gzip: { mime: 'application/gzip', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x1f, 0x8b, 0x08]) },
  bzip2: { mime: 'application/x-bzip2', category: 'archive', strong: true, test: (h) => ascii(h, 0, 'BZh') && h.length > 3 && h[3]! >= 0x31 && h[3]! <= 0x39 },
  xz: { mime: 'application/x-xz', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]) },
  zstd: { mime: 'application/zstd', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x28, 0xb5, 0x2f, 0xfd]) },
  lz4: { mime: 'application/x-lz4', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x04, 0x22, 0x4d, 0x18]) },
  sevenzip: { mime: 'application/x-7z-compressed', category: 'archive', strong: true, test: (h) => bytes(h, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) },
  rar: { mime: 'application/vnd.rar', category: 'archive', strong: true, test: (h) => ascii(h, 0, 'Rar!\x1a\x07') },
  tar: { mime: 'application/x-tar', category: 'archive', strong: true, test: isTar },
  // Fonts
  woff: { mime: 'font/woff', category: 'font', strong: true, test: (h) => ascii(h, 0, 'wOFF') },
  woff2: { mime: 'font/woff2', category: 'font', strong: true, test: (h) => ascii(h, 0, 'wOF2') },
  ttf: { mime: 'font/ttf', category: 'font', strong: false, test: (h) => bytes(h, 0, [0x00, 0x01, 0x00, 0x00]) || ascii(h, 0, 'true') },
  otf: { mime: 'font/otf', category: 'font', strong: true, test: (h) => ascii(h, 0, 'OTTO') },
  ttc: { mime: 'font/collection', category: 'font', strong: true, test: (h) => ascii(h, 0, 'ttcf') },
  eot: { mime: 'application/vnd.ms-fontobject', category: 'font', strong: false, test: (h) => bytes(h, 34, [0x4c, 0x50]) },
  // Data, 3D, design and model files
  sqlite: { mime: 'application/vnd.sqlite3', category: 'data', strong: true, test: (h) => ascii(h, 0, 'SQLite format 3\0') },
  parquet: { mime: 'application/vnd.apache.parquet', category: 'data', strong: true, test: (h) => ascii(h, 0, 'PAR1') },
  arrow: { mime: 'application/vnd.apache.arrow.file', category: 'data', strong: true, test: (h) => ascii(h, 0, 'ARROW1') },
  avro: { mime: 'application/avro', category: 'data', strong: true, test: (h) => bytes(h, 0, [0x4f, 0x62, 0x6a, 0x01]) },
  orc: { mime: 'application/x-orc', category: 'data', strong: false, test: (h) => ascii(h, 0, 'ORC') },
  hdf5: { mime: 'application/x-hdf5', category: 'data', strong: true, test: (h) => bytes(h, 0, [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]) },
  npy: { mime: 'application/x-npy', category: 'data', strong: true, test: (h) => bytes(h, 0, [0x93]) && ascii(h, 1, 'NUMPY') },
  gguf: { mime: 'application/x-gguf', category: 'data', strong: true, test: (h) => ascii(h, 0, 'GGUF') },
  tflite: { mime: 'application/x-tflite', category: 'data', strong: false, test: (h) => ascii(h, 4, 'TFL3') },
  glb: { mime: 'model/gltf-binary', category: 'design', strong: true, test: (h) => ascii(h, 0, 'glTF') },
  blend: { mime: 'application/x-blender', category: 'design', strong: true, test: (h) => ascii(h, 0, 'BLENDER') },
  fbx: { mime: 'application/octet-stream', category: 'design', strong: true, test: (h) => ascii(h, 0, 'Kaydara FBX Binary') },
  fig: { mime: 'application/x-figma', category: 'design', strong: true, test: (h) => ascii(h, 0, 'fig-kiwi') },
} satisfies Record<string, Signature>;

type SignatureId = keyof typeof SIGNATURES;
const SIGNATURE_IDS = Object.keys(SIGNATURES) as SignatureId[];

function indexOfAscii(head: Uint8Array, text: string): number {
  outer: for (let i = 0; i + text.length <= head.length; i++) {
    for (let j = 0; j < text.length; j++) if (head[i + j] !== text.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/** The strong signature the bytes carry, if any. */
function sniff(head: Uint8Array): SignatureId | null {
  for (const id of SIGNATURE_IDS) {
    const sig: Signature = SIGNATURES[id];
    if (sig.strong && (sig.sniffTest ?? sig.test)(head)) return id;
  }
  return null;
}

/**
 * Text: no NUL byte in the bytes read, or a UTF-16/UTF-32 byte-order mark.
 * Empty content is text.
 */
export function isTextContent(head: Uint8Array): boolean {
  if (bytes(head, 0, [0xff, 0xfe]) || bytes(head, 0, [0xfe, 0xff]) || bytes(head, 0, [0x00, 0x00, 0xfe, 0xff])) return true;
  return head.indexOf(0) === -1;
}

// ─── Programs and installers ─────────────────────────────────────────────────

/** Root-entry CLSIDs of Windows Installer files (.msi/.msm, .msp, .mst), as stored (little-endian GUID). */
const INSTALLER_CLSIDS = [0x84, 0x86, 0x82].map((first) => [first, 0x10, 0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46]);

/** A Windows Installer package: an OLE compound file whose root entry names the installer CLSID. */
function isWindowsInstaller(head: Uint8Array): boolean {
  if (!SIGNATURES.cfb.test(head) || head.length < 0x34) return false;
  const shift = u16le(head, 0x1e);
  if (shift !== 9 && shift !== 12) return false;
  const root = (u32le(head, 0x30) + 1) * (1 << shift);
  return INSTALLER_CLSIDS.some((clsid) => bytes(head, root + 0x50, clsid));
}

/** What kind of program the bytes are, or null. Runs before any other check, whatever the name says. */
export function detectProgram(head: Uint8Array): string | null {
  if (ascii(head, 0, 'MZ')) {
    const peAt = head.length >= 0x40 ? u32le(head, 0x3c) : -1;
    if (peAt >= 0x40 && bytes(head, peAt, [0x50, 0x45, 0x00, 0x00])) return 'windows-pe';
    // A DOS header is binary: real executables carry NUL bytes in it. Text that starts with "MZ" does not.
    if (head.subarray(0, 0x40).indexOf(0) !== -1) return 'dos-executable';
  }
  if (bytes(head, 0, [0x7f, 0x45, 0x4c, 0x46])) return 'elf';
  for (const magic of [[0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe]]) {
    if (bytes(head, 0, magic)) return 'mach-o';
  }
  if (bytes(head, 0, [0xca, 0xfe, 0xba, 0xbe]) && head.length >= 8) return u32be(head, 4) < 45 ? 'mach-o-universal' : 'java-class';
  if (bytes(head, 0, [0xca, 0xfe, 0xba, 0xbf])) return 'mach-o-universal';
  if (bytes(head, 0, [0x00, 0x61, 0x73, 0x6d])) return 'webassembly';
  if (isWindowsInstaller(head)) return 'windows-installer';
  if (ascii(head, 0, '!<arch>\n')) return 'ar-archive';
  if (bytes(head, 0, [0xed, 0xab, 0xee, 0xdb])) return 'rpm-package';
  // The four-letter magics below are followed by binary header fields, so text that starts with the same letters is not refused.
  if (ascii(head, 0, 'xar!') && head[4] === 0x00) return 'xar-package';
  if (ascii(head, 0, 'MSCF') && bytes(head, 4, [0x00, 0x00, 0x00, 0x00])) return 'windows-cabinet';
  if (bytes(head, 0, [0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])) return 'windows-shortcut';
  if (ascii(head, 0, 'Cr24') && bytes(head, 5, [0x00, 0x00, 0x00])) return 'browser-extension';
  if (ascii(head, 0, 'ITSF') && bytes(head, 5, [0x00, 0x00, 0x00])) return 'compiled-help';
  return null;
}

/**
 * Extensions of programs, installers, app packages and the Windows formats
 * that run on a double-click. Refused whatever the bytes are.
 */
export const BLOCKED_EXTENSIONS: ReadonlySet<string> = new Set([
  // Windows programs, libraries and installers
  'exe', 'dll', 'sys', 'scr', 'com', 'cpl', 'ocx', 'drv', 'efi', 'msi', 'msp', 'mst', 'msm', 'msix', 'msixbundle',
  'appx', 'appxbundle', 'appinstaller', 'application', 'appref-ms', 'xbap', 'gadget', 'cab', 'chm',
  // Windows formats that run on a double-click
  'vbs', 'vbe', 'jse', 'wsf', 'wsh', 'wsc', 'hta', 'pif', 'lnk', 'scf', 'reg', 'url', 'inf', 'msc', 'settingcontent-ms',
  // macOS
  'app', 'dmg', 'pkg', 'mpkg', 'dylib', 'kext', 'xip',
  // Linux
  'so', 'deb', 'rpm', 'snap', 'flatpak', 'flatpakref', 'appimage', 'run',
  // Mobile app packages
  'apk', 'aab', 'apks', 'xapk', 'ipa',
  // Java and WebAssembly programs
  'jar', 'war', 'ear', 'class', 'jnlp', 'wasm',
  // Browser and editor extension packages
  'crx', 'xpi', 'vsix',
]);

/** Declared Content-Types of programs and installers. Refused whatever the name and bytes are. */
export const BLOCKED_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-dosexec',
  'application/x-ms-dos-executable',
  'application/vnd.microsoft.portable-executable',
  'application/x-msi',
  'application/x-ms-installer',
  'application/x-ms-shortcut',
  'application/x-ms-application',
  'application/vnd.ms-cab-compressed',
  'application/x-executable',
  'application/x-elf',
  'application/x-sharedlib',
  'application/x-mach-binary',
  'application/x-apple-diskimage',
  'application/vnd.apple.installer+xml',
  'application/vnd.android.package-archive',
  'application/java-archive',
  'application/x-java-archive',
  'application/java-vm',
  'application/x-java-jnlp-file',
  'application/x-debian-package',
  'application/vnd.debian.binary-package',
  'application/x-rpm',
  'application/x-redhat-package-manager',
  'application/x-chrome-extension',
  'application/x-xpinstall',
  'application/wasm',
  'application/hta',
]);

// ─── The allowlist ───────────────────────────────────────────────────────────

/** `text`: any text. `any`: a format without a fixed signature; any bytes that are not a program. */
type Accept = SignatureId | 'text' | 'any' | readonly [SignatureId | 'text', string];

export interface UploadType {
  category: UploadCategory;
  /** The MIME type an accepted file is stored and served with. */
  mime: string;
  /** The contents this type accepts; the first match wins. */
  accept: readonly Accept[];
  extensions: readonly string[];
  /** Other MIME types a client declares for this type (used only for a file without an extension). */
  aliases?: readonly string[];
}

const type = (category: UploadCategory, mime: string, accept: readonly Accept[], extensions: readonly string[], aliases?: readonly string[]): UploadType => ({
  category,
  mime,
  accept,
  extensions,
  ...(aliases ? { aliases } : {}),
});

const OOXML = 'zip';
const CODE_EXTENSIONS = [
  'js', 'jsx', 'mjs', 'cjs', 'tsx', 'cts', 'py', 'pyw', 'pyi', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'c', 'h',
  'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'fs', 'vb', 'php', 'pl', 'pm', 'lua', 'r', 'jl', 'dart', 'ex', 'exs', 'erl', 'hs', 'ml',
  'clj', 'elm', 'zig', 'nim', 'sol', 'm', 'mm', 'groovy', 'gradle', 'sql', 'graphql', 'gql', 'proto', 'tf', 'hcl', 'nix', 'vue',
  'svelte', 'astro', 'ejs', 'pug', 'hbs', 'handlebars', 'mustache', 'jinja', 'j2', 'liquid', 'twig', 'scss', 'sass', 'less', 'styl',
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'command', 'ps1', 'psm1', 'psd1', 'bat', 'cmd', 'awk', 'sed', 'make', 'mk', 'cmake',
  'dockerfile', 'containerfile', 'diff', 'patch', 'asm', 's', 'wat', 'cu', 'glsl', 'hlsl', 'wgsl', 'v', 'sv', 'vhd', 'tex', 'bib',
  'sty', 'cls', 'lock', 'env', 'ini', 'cfg', 'conf', 'properties', 'editorconfig', 'gitignore', 'gitattributes', 'npmrc', 'log',
  'kanvax', 'rst', 'adoc', 'org', 'txt', 'text', 'srt', 'vtt', 'sub', 'po', 'strings', 'gpx', 'kml', 'obj', 'mtl', 'dxf',
  'step', 'stp', 'gltf',
] as const;

/**
 * Every accepted type. Extensions are lowercase, without the dot. A file
 * whose extension is not listed is accepted only as plain text or as an
 * allowlisted signature (see `checkUploadType`).
 */
export const UPLOAD_TYPES: readonly UploadType[] = [
  // Images
  type('image', 'image/png', ['png'], ['png'], ['image/apng']),
  type('image', 'image/jpeg', ['jpeg'], ['jpg', 'jpeg', 'jpe', 'jfif', 'pjpeg', 'pjp'], ['image/jpg', 'image/pjpeg']),
  type('image', 'image/gif', ['gif'], ['gif']),
  type('image', 'image/webp', ['webp'], ['webp']),
  type('image', 'image/bmp', ['bmp'], ['bmp', 'dib'], ['image/x-ms-bmp', 'image/x-bmp']),
  type('image', 'image/tiff', ['tiff'], ['tif', 'tiff', 'dng', 'cr2', 'nef', 'arw'], ['image/tif']),
  type('image', 'image/x-icon', ['ico'], ['ico', 'cur'], ['image/vnd.microsoft.icon']),
  type('image', 'image/heic', ['heif', 'avif'], ['heic', 'heif', 'hif'], ['image/heif', 'image/heic-sequence', 'image/heif-sequence']),
  type('image', 'image/avif', ['avif', 'heif'], ['avif']),
  type('image', 'image/jxl', ['jxl'], ['jxl']),
  type('image', 'image/jp2', ['jp2'], ['jp2', 'j2k', 'jpf', 'jpx']),
  type('image', 'image/svg+xml', ['text'], ['svg']),
  type('image', 'image/svg+xml', ['gzip'], ['svgz']),
  // Audio
  type('audio', 'audio/mpeg', ['mp3'], ['mp3'], ['audio/mp3', 'audio/mpeg3', 'audio/x-mpeg-3']),
  type('audio', 'audio/wav', ['wav'], ['wav', 'wave'], ['audio/x-wav', 'audio/wave', 'audio/vnd.wave']),
  type('audio', 'audio/flac', ['flac'], ['flac'], ['audio/x-flac']),
  type('audio', 'audio/ogg', ['ogg'], ['ogg', 'oga', 'opus', 'spx'], ['audio/opus', 'application/ogg']),
  type('audio', 'audio/aiff', ['aiff'], ['aif', 'aiff', 'aifc'], ['audio/x-aiff']),
  type('audio', 'audio/amr', ['amr'], ['amr']),
  type('audio', 'audio/midi', ['midi'], ['mid', 'midi'], ['audio/x-midi']),
  type('audio', 'audio/aac', ['aac', 'm4a'], ['aac'], ['audio/x-aac']),
  type('audio', 'audio/mp4', ['m4a', 'mp4'], ['m4a', 'm4b', 'm4p'], ['audio/x-m4a', 'audio/m4a']),
  type('audio', 'audio/x-caf', ['caf'], ['caf']),
  type('audio', 'audio/x-ms-wma', ['wma'], ['wma']),
  type('audio', 'audio/webm', ['matroska'], ['weba', 'mka']),
  // Video
  type('video', 'video/mp4', ['mp4', 'm4a', 'mov'], ['mp4', 'm4v', '3gp', '3g2', 'f4v'], ['video/x-m4v', 'video/3gpp', 'video/3gpp2']),
  type('video', 'video/quicktime', ['mov', 'mp4'], ['mov', 'qt']),
  type('video', 'video/webm', ['matroska'], ['webm', 'mkv'], ['video/x-matroska']),
  type('video', 'video/x-msvideo', ['avi'], ['avi'], ['video/avi', 'video/msvideo']),
  type('video', 'video/x-ms-wmv', ['asf'], ['wmv', 'asf'], ['video/x-ms-asf']),
  type('video', 'video/x-flv', ['flv'], ['flv']),
  type('video', 'video/mpeg', ['mpeg'], ['mpg', 'mpeg', 'mpe', 'm2v', 'vob'], ['video/x-mpeg']),
  type('video', 'video/mp2t', ['mpegts'], ['m2ts']),
  // Documents
  type('document', 'application/pdf', ['pdf'], ['pdf'], ['application/x-pdf']),
  type('document', 'application/msword', ['cfb'], ['doc', 'dot'], ['application/vnd.ms-word']),
  type('document', 'application/vnd.ms-excel', ['cfb'], ['xls', 'xlt', 'xla']),
  type('document', 'application/vnd.ms-powerpoint', ['cfb'], ['ppt', 'pps']),
  // .pot is a PowerPoint template or a gettext catalog.
  type('document', 'application/vnd.ms-powerpoint', ['cfb', ['text', 'text/plain']], ['pot']),
  type('document', 'application/vnd.ms-outlook', ['cfb'], ['msg']),
  type('document', 'application/vnd.visio', ['cfb', OOXML], ['vsd', 'vsdx']),
  type('document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', [OOXML], ['docx', 'docm', 'dotx', 'dotm']),
  type('document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', [OOXML], ['xlsx', 'xlsm', 'xltx', 'xltm', 'xlsb']),
  type('document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', [OOXML], ['pptx', 'pptm', 'potx', 'ppsx']),
  type('document', 'application/vnd.oasis.opendocument.text', [OOXML], ['odt', 'ott']),
  type('document', 'application/vnd.oasis.opendocument.spreadsheet', [OOXML], ['ods', 'ots']),
  type('document', 'application/vnd.oasis.opendocument.presentation', [OOXML], ['odp', 'otp']),
  type('document', 'application/vnd.oasis.opendocument.graphics', [OOXML], ['odg']),
  type('document', 'application/vnd.apple.pages', [OOXML], ['pages']),
  type('document', 'application/vnd.apple.numbers', [OOXML], ['numbers']),
  // .key is a Keynote deck or a PEM key.
  type('document', 'application/vnd.apple.keynote', [OOXML, ['text', 'text/plain']], ['key']),
  type('document', 'application/epub+zip', [OOXML], ['epub']),
  type('document', 'application/postscript', ['postscript', ['pdf', 'application/pdf']], ['ps', 'eps', 'ai']),
  // Certificates, keys and signatures: PEM text or DER/OpenPGP binary.
  type('document', 'application/octet-stream', [['text', 'text/plain'], 'any'], ['pem', 'crt', 'cer', 'der', 'csr', 'p7b', 'pub', 'asc', 'sig', 'gpg']),
  type('document', 'application/rtf', ['text'], ['rtf'], ['text/rtf']),
  type('document', 'message/rfc822', ['text'], ['eml', 'mbox']),
  // Text and structured data (read and served as text, never run)
  type('text', 'text/plain', ['text'], CODE_EXTENSIONS),
  // .ts and .mts are TypeScript or an MPEG transport stream.
  type('text', 'text/plain', ['text', ['mpegts', 'video/mp2t']], ['ts', 'mts']),
  type('text', 'text/markdown', ['text'], ['md', 'markdown', 'mdx'], ['text/x-markdown']),
  type('text', 'text/csv', ['text'], ['csv'], ['application/csv']),
  type('text', 'text/tab-separated-values', ['text'], ['tsv', 'tab']),
  type('text', 'application/json', ['text'], ['json', 'jsonc', 'json5', 'geojson', 'ipynb', 'har', 'webmanifest']),
  type('text', 'application/x-ndjson', ['text'], ['jsonl', 'ndjson']),
  type('text', 'application/yaml', ['text'], ['yaml', 'yml'], ['application/x-yaml', 'text/yaml', 'text/x-yaml']),
  type('text', 'application/toml', ['text'], ['toml']),
  type('text', 'application/xml', ['text'], ['xml', 'xsd', 'xsl', 'xslt', 'plist', 'rss', 'atom', 'drawio', 'bpmn'], ['text/xml']),
  type('text', 'text/html', ['text'], ['html', 'htm', 'xhtml', 'shtml']),
  type('text', 'text/css', ['text'], ['css']),
  type('text', 'text/calendar', ['text'], ['ics', 'ifb']),
  type('text', 'text/vcard', ['text'], ['vcf', 'vcard'], ['text/x-vcard']),
  // Archives
  type('archive', 'application/zip', ['zip'], ['zip']),
  type('archive', 'application/gzip', ['gzip'], ['gz', 'tgz'], ['application/x-gzip']),
  type('archive', 'application/x-bzip2', ['bzip2'], ['bz2', 'tbz', 'tbz2']),
  type('archive', 'application/x-xz', ['xz'], ['xz', 'txz']),
  type('archive', 'application/zstd', ['zstd'], ['zst', 'tzst']),
  type('archive', 'application/x-lz4', ['lz4'], ['lz4']),
  type('archive', 'application/x-7z-compressed', ['sevenzip'], ['7z']),
  type('archive', 'application/vnd.rar', ['rar'], ['rar'], ['application/x-rar-compressed', 'application/x-rar']),
  type('archive', 'application/x-tar', ['tar'], ['tar']),
  // Fonts
  type('font', 'font/woff', ['woff'], ['woff']),
  type('font', 'font/woff2', ['woff2'], ['woff2']),
  type('font', 'font/ttf', ['ttf'], ['ttf'], ['application/x-font-ttf', 'font/sfnt']),
  type('font', 'font/otf', ['otf', 'ttf'], ['otf'], ['application/x-font-otf']),
  type('font', 'font/collection', ['ttc'], ['ttc']),
  type('font', 'application/vnd.ms-fontobject', ['eot'], ['eot']),
  // Data, model, 3D and design files
  type('data', 'application/vnd.sqlite3', ['sqlite'], ['sqlite', 'sqlite3', 'db', 'db3'], ['application/x-sqlite3']),
  type('data', 'application/vnd.apache.parquet', ['parquet'], ['parquet']),
  type('data', 'application/vnd.apache.arrow.file', ['arrow'], ['arrow', 'feather']),
  type('data', 'application/avro', ['avro'], ['avro']),
  type('data', 'application/x-orc', ['orc'], ['orc']),
  type('data', 'application/x-hdf5', ['hdf5'], ['h5', 'hdf5', 'hdf', 'keras']),
  type('data', 'application/x-npy', ['npy'], ['npy']),
  type('data', 'application/zip', ['zip'], ['npz']),
  type('data', 'application/x-gguf', ['gguf'], ['gguf']),
  type('data', 'application/x-tflite', ['tflite'], ['tflite']),
  // Model weights and pickles have no fixed signature: any bytes that are not a program.
  type('data', 'application/octet-stream', ['any'], ['pt', 'pth', 'ckpt', 'safetensors', 'onnx', 'pkl', 'pickle', 'joblib', 'pb']),
  type('design', 'model/stl', ['text', 'any'], ['stl']),
  type('design', 'model/gltf-binary', ['glb'], ['glb']),
  type('design', 'application/x-blender', ['blend'], ['blend']),
  type('design', 'application/octet-stream', ['fbx', 'text'], ['fbx']),
  type('design', 'image/vnd.adobe.photoshop', ['psd'], ['psd', 'psb']),
  type('design', 'application/x-figma', ['fig'], ['fig']),
  type('design', 'application/zip', [OOXML], ['sketch', 'xd', '3mf', 'usdz']),
];

// replica-local: a constant index of UPLOAD_TYPES, built once at load and never written after.
const BY_EXTENSION = new Map<string, UploadType>();
// replica-local: a constant index of UPLOAD_TYPES, built once at load and never written after.
const BY_MIME = new Map<string, UploadType>();
for (const entry of UPLOAD_TYPES) {
  for (const ext of entry.extensions) {
    if (BY_EXTENSION.has(ext)) throw new Error(`upload-type-policy: .${ext} is listed twice`);
    if (BLOCKED_EXTENSIONS.has(ext)) throw new Error(`upload-type-policy: .${ext} is both allowed and blocked`);
    BY_EXTENSION.set(ext, entry);
  }
  for (const mime of [entry.mime, ...(entry.aliases ?? [])]) {
    if (mime !== 'application/octet-stream' && !BY_MIME.has(mime)) BY_MIME.set(mime, entry);
  }
}

// ─── The decision ────────────────────────────────────────────────────────────

/**
 * The extension a download would be saved with: lowercase, after the last
 * dot of the base name, ignoring the trailing dots and spaces Windows strips.
 * A dotfile (`.env`) has none.
 */
export function uploadExtension(filename: string): string {
  const base = filename.replace(/[. \s]+$/u, '').split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

const normalizeMime = (mime: string | null | undefined): string => (mime ?? '').split(';')[0]!.trim().toLowerCase();

const label = (filename: string): string => {
  const base = filename.split(/[\\/]/).pop()?.trim() || 'This file';
  return base.length > 80 ? `${base.slice(0, 77)}...` : base;
};

const reject = (code: UploadRejectionCode, filename: string, reason: string): UploadTypeVerdict => {
  const name = label(filename);
  const message =
    code === 'upload_type_blocked'
      ? `Could not upload ${name}. Kortix does not accept programs or installers.`
      : code === 'upload_content_mismatch'
        ? `Could not upload ${name}. Its contents do not match its file type.`
        : `Could not upload ${name}. Kortix does not accept this file type. Upload a document, image, audio, video, text, data or archive file.`;
  return { ok: false, code, message, reason };
};

/**
 * Refusals that need no bytes: a blocked extension or declared MIME type.
 * Routes that receive the bytes later (a signed upload URL, a block upload)
 * call this first, then `checkUploadType` once the bytes arrive.
 */
export function checkUploadName(input: { filename: string; mime?: string | null }): UploadTypeVerdict | null {
  const ext = uploadExtension(input.filename);
  if (BLOCKED_EXTENSIONS.has(ext)) return reject('upload_type_blocked', input.filename, `extension:.${ext}`);
  const mime = normalizeMime(input.mime);
  if (BLOCKED_MIME_TYPES.has(mime)) return reject('upload_type_blocked', input.filename, `mime:${mime}`);
  return null;
}

function accepts(entry: UploadType, head: Uint8Array): { mime: string; format: string } | null {
  for (const item of entry.accept) {
    const [kind, mime] = typeof item === 'string' ? [item, entry.mime] : item;
    if (kind === 'any') return { mime, format: 'opaque' };
    if (kind === 'text') {
      if (isTextContent(head) && sniff(head) === null) return { mime, format: 'text' };
      continue;
    }
    if ((SIGNATURES[kind] as Signature).test(head)) return { mime, format: kind };
  }
  return null;
}

/**
 * The upload type decision for one file. `head` is the file's first
 * `UPLOAD_SNIFF_BYTES` bytes (or all of it when shorter). `mime` is the
 * client's declared Content-Type; it is only used to refuse a program type
 * and to name the expected type of a file without an extension.
 */
export function checkUploadType(input: { filename: string; mime?: string | null; head: Uint8Array }): UploadTypeVerdict {
  const named = checkUploadName(input);
  if (named) return named;
  const { filename, head } = input;
  const program = detectProgram(head);
  if (program) return reject('upload_type_blocked', filename, `content:${program}`);
  const ext = uploadExtension(filename);
  const entry = ext ? BY_EXTENSION.get(ext) : BY_MIME.get(normalizeMime(input.mime));
  // An empty file runs nothing and contradicts nothing.
  if (head.byteLength === 0) return { ok: true, mime: entry?.mime ?? 'text/plain', category: entry?.category ?? 'text', format: 'empty' };
  const sniffed = sniff(head);
  if (entry) {
    const match = accepts(entry, head);
    if (match) return { ok: true, mime: match.mime, category: entry.category, format: match.format };
    // A raster image, audio or video file saved under another format's name
    // (a JPEG named .png) is kept as the format its bytes are.
    if (sniffed && SIGNATURES[sniffed].category === entry.category && ['image', 'audio', 'video'].includes(entry.category)) {
      return { ok: true, mime: SIGNATURES[sniffed].mime, category: entry.category, format: sniffed };
    }
    return reject('upload_content_mismatch', filename, `expected:${ext || normalizeMime(input.mime)} got:${sniffed ?? (isTextContent(head) ? 'text' : 'binary')}`);
  }
  if (sniffed) {
    const sig: Signature = SIGNATURES[sniffed];
    return { ok: true, mime: sig.mime, category: sig.category, format: sniffed };
  }
  if (isTextContent(head)) return { ok: true, mime: 'text/plain', category: 'text', format: 'text' };
  return reject('upload_type_not_allowed', filename, `unknown-binary${ext ? `:.${ext}` : ''}`);
}

/** The 415 a refused upload answers, as every upload route sends it. */
export function uploadTypeErrorResponse(verdict: Extract<UploadTypeVerdict, { ok: false }>): Response {
  return Response.json({ error: verdict.message, message: verdict.message, code: verdict.code }, { status: 415 });
}

/** Throws the 415 for a refused upload; returns the accepted type. */
export function assertUploadType(input: { filename: string; mime?: string | null; head: Uint8Array }): Extract<UploadTypeVerdict, { ok: true }> {
  const verdict = checkUploadType(input);
  if (!verdict.ok) throw new HTTPException(415, { message: verdict.message, res: uploadTypeErrorResponse(verdict) });
  return verdict;
}

/** Throws the 415 when the name or declared type alone refuses the upload. */
export function assertUploadName(input: { filename: string; mime?: string | null }): void {
  const verdict = checkUploadName(input);
  if (verdict && !verdict.ok) throw new HTTPException(415, { message: verdict.message, res: uploadTypeErrorResponse(verdict) });
}

/** The first `UPLOAD_SNIFF_BYTES` of base64 content, decoding only that much. */
export function base64UploadHead(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64.slice(0, Math.ceil(UPLOAD_SNIFF_BYTES / 3) * 4), 'base64'));
}

/** The first `UPLOAD_SNIFF_BYTES` of a stream, read without consuming more than needed. */
export async function readUploadHead(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < UPLOAD_SNIFF_BYTES) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const head = new Uint8Array(Math.min(size, UPLOAD_SNIFF_BYTES));
  let at = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, head.length - at);
    head.set(chunk.subarray(0, take), at);
    at += take;
    if (at >= head.length) break;
  }
  return head;
}
