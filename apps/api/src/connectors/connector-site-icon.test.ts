import { beforeEach, expect, test } from 'bun:test';

import {
  clearSiteIconCacheForTest,
  pickSiteIcon,
  siteDomainForHost,
  siteIconForHost,
  type SiteFetch,
} from './connector-site-icon';

beforeEach(() => clearSiteIconCacheForTest());

test('the site that owns a host is its registrable domain', () => {
  expect(siteDomainForHost('mcp.snaps.test')).toBe('snaps.test');
  expect(siteDomainForHost('api.mobbin.com')).toBe('mobbin.com');
  expect(siteDomainForHost('example.com')).toBe('example.com');
  expect(siteDomainForHost('mcp.example.co.uk')).toBe('example.co.uk');
});

test('an IP address, a single label or a local-only name has no site', () => {
  for (const host of ['10.0.0.5', 'localhost', 'mcp', 'box.local', 'svc.internal', '[::1]', 'a.lan']) {
    expect(siteDomainForHost(host)).toBeNull();
  }
});

test('a page icon ranks apple-touch-icon, then SVG, then the largest size', () => {
  const page = 'https://www.example.test/home';
  expect(
    pickSiteIcon(
      `<link rel="icon" href="/favicon.ico" sizes="16x16 32x32">
       <link rel="icon" type="image/png" href="/icon-96.png" sizes="96x96">
       <link rel=apple-touch-icon href='/touch.png'>`,
      page,
    ),
  ).toBe('https://www.example.test/touch.png');
  expect(
    pickSiteIcon('<link rel="icon" href="/a.png" sizes="32x32"><link rel="shortcut icon" href="/b.svg">', page),
  ).toBe('https://www.example.test/b.svg');
  expect(
    pickSiteIcon('<link rel="icon" href="/a.png" sizes="32x32"><link href="https://cdn.test/b.png" rel="icon" sizes="192x192">', page),
  ).toBe('https://cdn.test/b.png');
});

test('a page with no usable icon link picks nothing', () => {
  const page = 'https://example.test/';
  expect(pickSiteIcon('<link rel="stylesheet" href="/a.css">', page)).toBeNull();
  expect(pickSiteIcon('<link rel="icon" href="data:image/png;base64,AAAA">', page)).toBeNull();
  expect(pickSiteIcon('<link rel="icon" href="javascript:alert(1)">', page)).toBeNull();
});

function htmlFetch(html: string, calls: string[], finalUrl?: string): SiteFetch {
  return async (url, init) => {
    calls.push(url);
    init.checkUrl?.(new URL(url), null);
    if (finalUrl) init.checkUrl?.(new URL(finalUrl), new URL(url));
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
}

test('reads the home page of the owning site once, resolving against the final URL', async () => {
  const calls: string[] = [];
  const fetchImpl = htmlFetch('<link rel="apple-touch-icon" href="/touch.png">', calls, 'https://www.snaps.test/');
  expect(await siteIconForHost('mcp.snaps.test', fetchImpl)).toBe('https://www.snaps.test/touch.png');
  expect(await siteIconForHost('api.snaps.test', fetchImpl)).toBe('https://www.snaps.test/touch.png');
  expect(calls).toEqual(['https://snaps.test/']);
});

test('a page that links no icon falls back to /favicon.ico', async () => {
  expect(await siteIconForHost('mcp.plain.test', htmlFetch('<title>x</title>', []))).toBe('https://plain.test/favicon.ico');
});

test('a refused, failing or non-2xx site gets no icon and never rejects', async () => {
  const refused: SiteFetch = async () => {
    throw new Error('egress blocked: private address');
  };
  expect(await siteIconForHost('mcp.private.test', refused)).toBeNull();
  const notFound: SiteFetch = async () => new Response('nope', { status: 404 });
  expect(await siteIconForHost('mcp.gone.test', notFound)).toBeNull();
  let calls = 0;
  expect(await siteIconForHost('10.1.2.3', async () => (calls++, new Response('')))).toBeNull();
  expect(calls).toBe(0);
});
