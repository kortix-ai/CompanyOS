/**
 * The icon a public site publishes for itself, for a connector the catalogue
 * cannot place (a custom MCP URL such as `https://mcp.snaps.design/mcp`).
 *
 * The API reads the home page of the site that owns the connector's host
 * (`mcp.snaps.design` → `https://snaps.design/`) and takes the icon the page
 * links. The request goes to that site only, through the SSRF guard: a host
 * that resolves to a private address gets no icon, and the hostname is never
 * sent to a third-party icon service (`connector-icon.ts`).
 *
 * Results are cached per site for the whole process: a found icon for a day,
 * a miss for an hour. A cold read is capped by the caller.
 */
import { safeEgressFetch } from '../shared/ssrf-guard';

const HIT_TTL_MS = 24 * 60 * 60_000;
const MISS_TTL_MS = 60 * 60_000;
const CACHE_MAX = 500;
const FETCH_TIMEOUT_MS = 4000;
const MAX_HTML_BYTES = 512 * 1024;

/** Second-level labels under a two-letter country code (`example.co.uk`). */
const COUNTRY_SLDS = new Set(['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'or', 'ne', 'go']);

/** Names that never resolve on the public internet. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.intranet', '.corp'];

/**
 * The site that owns `host`: its registrable domain, best effort
 * (`api.mobbin.com` → `mobbin.com`, `mcp.example.co.uk` → `example.co.uk`).
 * `null` for an IP address, a single-label name, or a local-only name.
 */
export function siteDomainForHost(host: string): string | null {
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  if (!name || name.includes(':') || /^[\d.]+$/.test(name)) return null;
  if (name === 'localhost' || LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return null;
  const labels = name.split('.');
  if (labels.length < 2 || labels.some((label) => !/^[a-z0-9-]+$/.test(label))) return null;
  const tld = labels[labels.length - 1]!;
  const sld = labels[labels.length - 2]!;
  const keep = tld.length === 2 && COUNTRY_SLDS.has(sld) && labels.length >= 3 ? 3 : 2;
  return labels.slice(-keep).join('.');
}

interface IconLink {
  href: string;
  rank: number;
  size: number;
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : null;
}

function largestSize(sizes: string | null): number {
  if (!sizes) return 0;
  if (/\bany\b/i.test(sizes)) return 512;
  return Math.max(0, ...[...sizes.matchAll(/(\d+)x\d+/gi)].map((m) => Number(m[1])));
}

/**
 * The best icon a page links, as an absolute http(s) URL: an
 * `apple-touch-icon` (a 180 px square tile) first, then the largest `icon`,
 * an SVG counting as large. `null` when the page links none.
 */
export function pickSiteIcon(html: string, pageUrl: string): string | null {
  const links: IconLink[] = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = attribute(tag, 'rel')?.toLowerCase().split(/\s+/) ?? [];
    const href = attribute(tag, 'href');
    if (!href || href.startsWith('data:')) continue;
    const touch = rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed');
    if (!touch && !rel.includes('icon')) continue;
    const svg = /\.svg(?:$|[?#])/i.test(href) || attribute(tag, 'type') === 'image/svg+xml';
    links.push({
      href,
      rank: touch ? 2 : svg ? 1 : 0,
      size: touch ? 180 : svg ? 512 : largestSize(attribute(tag, 'sizes')),
    });
  }
  links.sort((a, b) => b.rank - a.rank || b.size - a.size);
  for (const link of links) {
    try {
      const url = new URL(link.href, pageUrl);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.toString();
    } catch {
      // A malformed href: try the next one.
    }
  }
  return null;
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < MAX_HTML_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_HTML_BYTES));
}

export type SiteFetch = (
  url: string,
  init: RequestInit & { checkUrl?: (url: URL, from: URL | null) => void },
) => Promise<Response>;

async function loadSiteIcon(domain: string, fetchImpl: SiteFetch): Promise<string | null> {
  // The guard pins the resolved address, so `res.url` is not the page's URL:
  // the last URL it checked is (a redirect to `www.` included).
  let finalUrl = `https://${domain}/`;
  const res = await fetchImpl(finalUrl, {
    method: 'GET',
    headers: { accept: 'text/html' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    checkUrl: (url) => {
      finalUrl = url.href;
    },
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const type = res.headers.get('content-type') ?? '';
  const html = type.includes('html') ? await readCapped(res) : '';
  if (!html) await res.body?.cancel().catch(() => undefined);
  // A site that links no icon still serves the browser default.
  return pickSiteIcon(html, finalUrl) ?? new URL('/favicon.ico', finalUrl).toString();
}

// replica-local: a per-process cache of public site icons; a cold replica refetches.
const cache = new Map<string, { at: number; ttl: number; value: Promise<string | null> }>();

/**
 * The icon of the site that owns `host`, or `null`. Never rejects. Concurrent
 * reads of one site share a request.
 */
export function siteIconForHost(host: string, fetchImpl: SiteFetch = safeEgressFetch): Promise<string | null> {
  const domain = siteDomainForHost(host);
  if (!domain) return Promise.resolve(null);
  const now = Date.now();
  const hit = cache.get(domain);
  if (hit && now - hit.at < hit.ttl) return hit.value;
  const entry = { at: now, ttl: HIT_TTL_MS, value: Promise.resolve<string | null>(null) };
  entry.value = loadSiteIcon(domain, fetchImpl)
    .catch(() => null)
    .then((icon) => {
      if (!icon) entry.ttl = MISS_TTL_MS;
      return icon;
    });
  cache.delete(domain);
  cache.set(domain, entry);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return entry.value;
}

/** Test seam: forget every cached site icon. */
export function clearSiteIconCacheForTest(): void {
  cache.clear();
}
