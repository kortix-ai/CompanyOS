/**
 * The title, site name, icon, description and image at the start of an HTML
 * page, read without a DOM. Pure functions over text the caller already
 * fetched: a channel link's page (projects/lib/link-unfurl.ts), a static
 * App's `index.html` and an external App's page (apps/site-icon.ts).
 */
import { parseHTML } from 'linkpeek';

const TITLE_MAX = 200;
const SITE_MAX = 100;
const URL_MAX = 2048;
const DESCRIPTION_MAX = 300;

/** `description` and `imageUrl` feed a doc's link card (the link-preview route); a channel link stores the first three. */
export type LinkMeta = { title: string | null; siteName: string | null; iconUrl: string | null; description: string | null; imageUrl: string | null };

/** Control, bidi, zero-width and BOM characters, and lone surrogates: never stored. */
const INVISIBLE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Anything shaped like an HTML tag, after decoding. `1 < 2` and `<2026>` are not tags. */
const TAG_LIKE = /<\/?[a-z!?][^<>]*>/gi;

/**
 * Tag-shaped text removed until none is left: removing `<b>` from `<scr<b>ipt>`
 * forms `<script>`. Past 10 passes the input is built to nest, so every angle
 * bracket goes; the pass cap keeps a crafted page linear.
 */
function stripTags(text: string): string {
  for (let pass = 0; pass < 10; pass++) {
    const next = text.replace(TAG_LIKE, '');
    if (next === text) return text;
    text = next;
  }
  return text.replace(/[<>]/g, '');
}

/**
 * Plain text from decoded page text (linkpeek decodes the entities): tag-shaped
 * text, control, bidi and zero-width characters removed, whitespace collapsed,
 * capped. The result is untrusted outside text: a consumer that is not React
 * escaping must still escape it, and an agent prompt must frame it as outside
 * content.
 */
function cleanText(raw: string | null, max: number): string | null {
  if (!raw) return null;
  const text = stripTags(raw.replace(/\s+/g, ' ').replace(INVISIBLE, '')).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

/** The attributes of one tag, names lowercased. */
function attributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of tag.matchAll(/([a-z_:][-a-z0-9_:.]{0,63})\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    const name = m[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/** An http(s) URL of `href` against `base`, or null. */
function absoluteHttpUrl(href: string, base: string): string | null {
  try {
    const url = new URL(href.trim(), base);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    return url.href.length <= URL_MAX ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Read the title, site name, icon, description and image from the head of an
 * HTML page. linkpeek (`parseHTML`, a streaming HTML parser) reads the text
 * fields and the image: `og:title` wins over `<title>`, `og:description` over
 * `description`, and every HTML entity is decoded. The image is kept only as
 * an https URL. The icon keeps the browser tab's rule: `rel="icon"` wins over
 * `apple-touch-icon`, resolved against `baseUrl`; a non-http(s) icon is
 * dropped. An icon `<link>` is read only up to 1,024 characters of attributes
 * and a name only up to 64, so a crafted page costs at most a constant per
 * character.
 */
export function parseLinkMeta(html: string, baseUrl: string): LinkMeta {
  const page = parseHTML(html, baseUrl);
  // linkpeek answers the host name when a page names no site; a link card shows the host itself.
  const host = new URL(baseUrl).hostname.replace(/^www\./, '');
  const image = page.image ? absoluteHttpUrl(page.image, baseUrl) : null;
  return {
    title: cleanText(page.title, TITLE_MAX),
    siteName: page.siteName === host ? null : cleanText(page.siteName, SITE_MAX),
    iconUrl: iconUrl(html, baseUrl),
    description: cleanText(page.description, DESCRIPTION_MAX),
    imageUrl: image?.startsWith('https:') ? image : null,
  };
}

/** The head's `rel="icon"` link, else its `apple-touch-icon`, as an http(s) URL. */
function iconUrl(html: string, baseUrl: string): string | null {
  // Only the head carries these tags; the rest is not scanned.
  const headEnd = html.search(/<\/head\s*>|<body[\s>]/i);
  const head = headEnd === -1 ? html : html.slice(0, headEnd);
  let icon: string | null = null;
  let touchIcon: string | null = null;
  for (const m of head.matchAll(/<link\b([^<>]{0,1024})>/gi)) {
    const attrs = attributes(m[1]!);
    const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    const href = attrs.get('href');
    if (!href) continue;
    if (rel.includes('icon') && icon === null) icon = absoluteHttpUrl(href, baseUrl);
    else if (rel.includes('apple-touch-icon') && touchIcon === null) touchIcon = absoluteHttpUrl(href, baseUrl);
  }
  return icon ?? touchIcon;
}

/** The `charset` parameter of a Content-Type value, unquoted and trimmed. */
function charsetParam(contentType: string): string | undefined {
  const m = /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(contentType);
  return (m?.[1] ?? m?.[2] ?? m?.[3])?.trim();
}

/** The encoding a charset label names, or null when the runtime does not know it. */
function encodingOf(label: string | undefined): string | null {
  if (!label?.trim()) return null;
  try {
    return new TextDecoder(label.trim()).encoding;
  } catch {
    return null;
  }
}

/**
 * The page text from its bytes, in the charset the page declares (HTML spec
 * order): a byte-order mark, else the Content-Type header, else a
 * `<meta charset>` or `<meta http-equiv="Content-Type">` in the first 1,024
 * bytes, else UTF-8. A label the runtime does not know is skipped.
 */
export function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const bom =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? 'utf-8'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : bytes[0] === 0xff && bytes[1] === 0xfe
          ? 'utf-16le'
          : null;
  const header = () => encodingOf(charsetParam(contentType));
  const meta = () => {
    // The first 1,024 bytes without comments; each <meta> is read by its attributes, and an unknown label moves on to the next one.
    const prescan = new TextDecoder('windows-1252').decode(bytes.subarray(0, 1024)).replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    for (const m of prescan.matchAll(/<meta\b([^<>]*)>/gi)) {
      const attrs = attributes(m[1]!);
      const httpEquiv = attrs.get('http-equiv')?.toLowerCase() === 'content-type';
      const encoding = encodingOf(attrs.get('charset') ?? (httpEquiv ? charsetParam(attrs.get('content') ?? '') : undefined));
      if (!encoding) continue;
      // A page that claims UTF-16 in ASCII-compatible bytes is UTF-8; x-user-defined means windows-1252 here.
      if (encoding.startsWith('utf-16')) return 'utf-8';
      return encoding === 'x-user-defined' ? 'windows-1252' : encoding;
    }
    return null;
  };
  return new TextDecoder(bom ?? header() ?? meta() ?? 'utf-8').decode(bytes);
}

/** At most `max` bytes of the body, then the stream is cancelled. */
export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(Math.min(size, max));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, out.length - at);
    out.set(part, at);
    at += part.length;
    if (at === out.length) break;
  }
  return out;
}
