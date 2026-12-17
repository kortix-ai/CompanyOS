import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

import { PARALLEL_SUBPROCESSOR_NAME, SUBPROCESSORS_CORE, subprocessorEffectiveDate } from '@kortix/shared/subprocessors';
import type { ProxyServiceConfig } from '../../config/proxy-services';
import { runWithContext } from '../../../lib/request-context';

// Web search moves from Tavily to Parallel. The router keeps Tavily's request
// and answer shape on `POST /v1/router/tavily/search`, so the session tools,
// voice and ejected web_search copies keep working. Parallel gets no search on
// prod before its subprocessor effective date (DPA section 7.3).

let requestBody = '';
let authMode: 'kortix-key' | 'own-key' = 'kortix-key';
const refunds: string[] = [];
const reserved: string[] = [];
const fetched: Array<{ host: string; path: string; body: any; key: string | null }> = [];

const config: Record<string, unknown> = {};
mock.module('../../../config', () => ({ config }));
mock.module('../../../accounts/data-boundary-core', () => ({
  accountDataBoundary: async () => null,
  dataBoundaryRefusal: () => ({}),
  EU_WEB_SEARCH_FROM: '9999-12-31',
  euWebSearchState: () => 'no_key',
}));
mock.module('./helpers', () => ({
  tryAuthenticate: async () =>
    authMode === 'kortix-key'
      ? { isKortixUser: true, accountId: 'acct-synthetic' }
      : { isKortixUser: true, isPassthrough: true, accountId: 'acct-synthetic' },
  buildForwardHeaders: () => new Headers(),
  getRequestBody: async () => requestBody,
  matchAllowedRoute: (_method: string, path: string) => ({ path, methods: ['POST'] }),
  reserveToolProxyCredits: async (_account: string, tool: string) => {
    reserved.push(tool);
    return 'reservation-synthetic';
  },
  refundToolReservation: async (_reservation: unknown, description: string) => {
    refunds.push(description);
  },
  injectApiKey: (_service: unknown, _headers: Headers, body: unknown) => body,
}));
mock.module('../../../lib/logger', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

const { handleProxy } = await import('./handlers');
const { parallelNoticeServed } = await import('./parallel-search');

const originalFetch = globalThis.fetch;
type Answer = { status: number; body: unknown };

const PARALLEL_OK: Answer = {
  status: 200,
  body: {
    search_id: 'search_synthetic',
    results: [
      { url: 'https://guide.example/tray', title: 'Cable tray guide', publish_date: '2026-11-02', excerpts: ['Mount it under the desk.', 'Use two screws.'] },
      { url: 'https://shop.example/tray', title: null, publish_date: null, excerpts: ['Buy a tray.'] },
    ],
    warnings: null,
    usage: [{ name: 'sku_search', count: 1 }],
    session_id: 'session_synthetic',
  },
};
const SERPER_OK: Answer = {
  status: 200,
  body: {
    organic: [{ title: 'Serper hit', link: 'https://serper.example/a', snippet: 'From Google.' }],
    images: [{ imageUrl: 'https://img.example/tray.jpg', title: 'A tray' }],
  },
};
const TAVILY_OK: Answer = { status: 200, body: { query: 'q', answer: 'Tavily answer', results: [], images: [] } };

function network(parallel: Answer = PARALLEL_OK) {
  const upstream = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const headers = new Headers(init?.headers);
    fetched.push({ host: url.host, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null, key: headers.get('x-api-key') });
    const answer = url.host === 'api.parallel.ai' ? parallel : url.host === 'google.serper.dev' ? SERPER_OK : TAVILY_OK;
    return Response.json(answer.body, { status: answer.status });
  };
  globalThis.fetch = Object.assign(upstream, { preconnect: originalFetch.preconnect });
}

const tavily: ProxyServiceConfig = {
  name: 'tavily',
  targetBaseUrl: 'https://api.tavily.com',
  getKortixApiKey: () => 'tavily-managed-key',
  keyInjection: { type: 'json_body_field', field: 'api_key' },
  allowedRoutes: [],
  billingToolName: 'proxy_tavily',
};

function search(body: Record<string, unknown>) {
  requestBody = JSON.stringify(body);
  const url = 'https://api.example/v1/router/tavily/search';
  const context = { req: { url, method: 'POST', header: () => undefined, raw: new Request(url, { method: 'POST', body: requestBody }) } };
  return runWithContext('POST', '/v1/router/tavily/search', () => handleProxy(context, tavily, 'tavily'));
}

beforeEach(() => {
  authMode = 'kortix-key';
  Object.assign(config, {
    KORTIX_BILLING_INTERNAL_ENABLED: true,
    INTERNAL_KORTIX_ENV: 'dev',
    PARALLEL_API_URL: 'https://api.parallel.ai',
    PARALLEL_API_KEY: 'parallel-managed-key',
    SERPER_API_URL: 'https://google.serper.dev',
    SERPER_API_KEY: 'serper-managed-key',
  });
  refunds.length = 0;
  reserved.length = 0;
  fetched.length = 0;
  network();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a Tavily search runs on Parallel fast and answers in Tavily's shape, without `answer`", async () => {
  const response = await search({ query: 'desk cable tray', max_results: 5, search_depth: 'basic', include_answer: true });
  expect(response.status).toBe(200);
  expect(response.headers.get('X-Kortix-Backend')).toBe('parallel');
  const body = await response.json();
  expect('answer' in body).toBe(false);
  expect('images' in body).toBe(false);
  expect(body.query).toBe('desk cable tray');
  expect(body.results).toEqual([
    { title: 'Cable tray guide', url: 'https://guide.example/tray', content: 'Mount it under the desk.\n\nUse two screws.', score: 1, published_date: '2026-11-02' },
    { title: '', url: 'https://shop.example/tray', content: 'Buy a tray.', score: 0.5 },
  ]);
  expect(fetched.map((f) => f.host)).toEqual(['api.parallel.ai']);
  expect(fetched[0]).toMatchObject({
    path: '/v1/search',
    key: 'parallel-managed-key',
    body: { objective: 'desk cable tray', search_queries: ['desk cable tray'], mode: 'fast', max_chars_total: 7500, advanced_settings: { max_results: 5 } },
  });
  expect(reserved).toEqual(['proxy_parallel']);
  expect(refunds).toEqual([]);
});

test('advanced depth, news, domains and images map to Parallel advanced, after_date, source_policy and Serper images', async () => {
  const response = await search({
    query: 'cable tray recall',
    search_depth: 'advanced',
    topic: 'news',
    include_domains: ['news.example'],
    include_images: true,
    include_image_descriptions: true,
  });
  const body = await response.json();
  expect(body.images).toEqual([{ url: 'https://img.example/tray.jpg', description: 'A tray' }]);
  const parallel = fetched.find((f) => f.host === 'api.parallel.ai')!;
  expect(parallel.body.mode).toBe('advanced');
  const week = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  expect(parallel.body.advanced_settings.source_policy).toEqual({ include_domains: ['news.example'], after_date: week });
  expect(fetched.find((f) => f.host === 'google.serper.dev')?.path).toBe('/images');
  expect(reserved).toEqual(['proxy_parallel_advanced']);
});

test("Parallel refusing Kortix's key is refunded and served by the Serper fallback", async () => {
  network({ status: 429, body: { type: 'error', error: { ref_id: 'r', message: 'rate limited' } } });
  const response = await search({ query: 'desk cable tray' });
  expect(response.status).toBe(200);
  expect(response.headers.get('X-Kortix-Backend')).toBe('serper');
  expect((await response.json()).results[0].url).toBe('https://serper.example/a');
  expect(refunds).toEqual(['Tool reservation refund after upstream error: parallel 429']);
});

test('a Parallel 5xx is refunded and answers 502 tool_unavailable', async () => {
  network({ status: 500, body: { message: 'boom' } });
  const response = await search({ query: 'desk cable tray' });
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ error: 'tool_unavailable', service: 'parallel', upstream_status: 500 });
  expect(refunds).toHaveLength(1);
});

test('without PARALLEL_API_KEY, Tavily serves the search as before', async () => {
  config.PARALLEL_API_KEY = '';
  const response = await search({ query: 'desk cable tray' });
  expect((await response.json()).answer).toBe('Tavily answer');
  expect(fetched.map((f) => f.host)).toEqual(['api.tavily.com']);
});

test("an account's own Tavily key still reaches Tavily", async () => {
  authMode = 'own-key';
  await search({ query: 'desk cable tray' });
  expect(fetched.map((f) => f.host)).toEqual(['api.tavily.com']);
});

test("on prod, Parallel gets no search before its subprocessor row's effective date", () => {
  const row = SUBPROCESSORS_CORE.find((r) => r.name === PARALLEL_SUBPROCESSOR_NAME)!;
  const effective = subprocessorEffectiveDate(row)!;
  expect(effective).toBe('2027-01-18');
  expect(parallelNoticeServed('prod', '2027-01-17')).toBe(false);
  expect(parallelNoticeServed('prod', effective)).toBe(true);
  expect(parallelNoticeServed('dev', '2026-12-12')).toBe(true);
});
