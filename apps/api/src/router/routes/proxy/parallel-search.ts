import { PARALLEL_SUBPROCESSOR_NAME, SUBPROCESSORS_CORE, subprocessorEffectiveDate } from '@kortix/shared/subprocessors';
import { config } from '../../../config';
import { logger } from '../../../lib/logger';
import { timeUpstream } from '../../../middleware/upstream-timing';
import type { ProxyServiceConfig } from '../../config/proxy-services';
import { refundToolReservation, reserveToolProxyCredits } from './helpers';
import { serveWebFallback } from './web-fallback';

/**
 * The router's web search on Parallel (Parallel Web Systems, Inc.): a Kortix
 * account's `POST /v1/router/tavily/search` and Kortix Toolbox's web_search,
 * once `PARALLEL_API_KEY` is set and, on prod, from Parallel's subprocessor
 * effective date (DPA section 7.3, the `compliance` skill). Until then Tavily
 * serves it as before.
 *
 * The request and the answer keep Tavily's shape, so the session tools, voice
 * and a project's ejected web_search copy do not change. Parallel writes no
 * answer: the answer has no `answer` key. `include_images` asks Serper's image
 * search in parallel. A user's own Tavily key (passthrough) still reaches
 * Tavily; an account with the EU data boundary on never gets here (Staan).
 *
 * - `search_depth` `basic` is Parallel `fast` ($1 per 1,000, ~0.7 s),
 *   `advanced` is Parallel `advanced` ($5 per 1,000, ~3 s). Billed
 *   `proxy_parallel` / `proxy_parallel_advanced`.
 * - `time_range`/`days`, and `topic: 'news'` (the last 7 days, as Tavily),
 *   become `after_date`. `include_domains`/`exclude_domains` pass through.
 * - Parallel refusing Kortix's account (401, 402, 429) is served by the
 *   Serper fallback (web-fallback.ts), as for Tavily.
 */

const SEARCH_TIMEOUT_MS = 20_000;
const IMAGE_TIMEOUT_MS = 5_000;
const MAX_RESULTS = 20;
/** Excerpt characters per result, bounded in total: about 1,500 a result. */
const CHARS_PER_RESULT = 1_500;
const ACCOUNT_REFUSALS = new Set([401, 402, 429]);
const RANGE_DAYS: Record<string, number> = { day: 1, d: 1, week: 7, w: 7, month: 30, m: 30, year: 365, y: 365 };

/**
 * On prod, Parallel may receive searches only from its subprocessor row's
 * effective date. Other environments hold synthetic data. Pure.
 */
export function parallelNoticeServed(env: string, today: string): boolean {
  if (env !== 'prod') return true;
  const row = SUBPROCESSORS_CORE.find((r) => r.name === PARALLEL_SUBPROCESSOR_NAME);
  const effective = row ? subprocessorEffectiveDate(row) : null;
  return row !== undefined && (effective === null || today >= effective);
}

/** Parallel serves this router request instead of the service called. */
export function servedByParallel(service: ProxyServiceConfig, method: string, subPath: string): boolean {
  return (
    service.name === 'tavily' &&
    subPath === '/search' &&
    method.toUpperCase() === 'POST' &&
    Boolean(config.PARALLEL_API_KEY) &&
    parallelNoticeServed(config.INTERNAL_KORTIX_ENV, new Date().toISOString().slice(0, 10))
  );
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];

/** `YYYY-MM-DD` of the earliest publish date a Tavily request asks for, or null. Pure. */
export function afterDate(request: Record<string, unknown>, now: Date): string | null {
  const days =
    RANGE_DAYS[String(request.time_range ?? '')] ??
    (Number(request.days) > 0 ? Number(request.days) : request.topic === 'news' ? 7 : null);
  if (!days) return null;
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/** A Tavily `/search` request as a Parallel `/v1/search` request. Pure. */
export function parallelRequest(request: Record<string, unknown>, now: Date) {
  const query = String(request.query ?? '').trim();
  const max = Math.max(1, Math.min(Number(request.max_results) || 5, MAX_RESULTS));
  const after = afterDate(request, now);
  const include = strings(request.include_domains);
  const exclude = strings(request.exclude_domains);
  const sourcePolicy = {
    ...(include.length ? { include_domains: include } : {}),
    ...(exclude.length ? { exclude_domains: exclude } : {}),
    ...(after ? { after_date: after } : {}),
  };
  return {
    objective: query,
    search_queries: [query],
    mode: request.search_depth === 'advanced' ? 'advanced' : 'fast',
    max_chars_total: max * CHARS_PER_RESULT,
    advanced_settings: {
      max_results: max,
      ...(Object.keys(sourcePolicy).length ? { source_policy: sourcePolicy } : {}),
    },
  };
}

type ParallelResult = { url?: string; title?: string | null; publish_date?: string | null; excerpts?: string[] };

/** Parallel's results in Tavily's result shape: the excerpts are the content. Pure. */
export function tavilyResults(results: ParallelResult[] | undefined, max: number) {
  return (results ?? [])
    .filter((r) => r.url)
    .slice(0, max)
    .map((r, index, all) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      content: (r.excerpts ?? []).join('\n\n'),
      // Parallel ranks without a score: Tavily's 0..1, from the rank.
      score: Number((1 - index / Math.max(all.length, 1)).toFixed(3)),
      ...(r.publish_date ? { published_date: r.publish_date } : {}),
    }));
}

/** Serper's images for the query in Tavily's image shape; none on any failure. */
async function images(query: string, max: number, described: boolean): Promise<Array<string | { url: string; description: string }>> {
  if (!config.SERPER_API_KEY) return [];
  try {
    const response = await fetch(`${config.SERPER_API_URL}/images`, {
      method: 'POST',
      headers: { 'X-API-KEY': config.SERPER_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: query, num: 10 }),
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    if (!response.ok) return [];
    const data = (await response.json()) as { images?: Array<{ imageUrl?: string; title?: string }> };
    return (data.images ?? [])
      .filter((image) => image.imageUrl)
      .slice(0, Math.min(max, 10))
      .map((image) => (described ? { url: image.imageUrl!, description: image.title ?? '' } : image.imageUrl!));
  } catch {
    return [];
  }
}

const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status });

/** A Kortix account's Tavily `/search`, served by Parallel and billed to `accountId`. */
export async function serveParallelSearch(
  service: ProxyServiceConfig,
  subPath: string,
  body: ArrayBuffer | string | undefined,
  accountId: string,
): Promise<Response> {
  let request: Record<string, unknown>;
  try {
    const parsed = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    request = parsed;
  } catch {
    return json(400, { error: 'invalid_request', message: 'The search request is not a JSON object.' });
  }
  const query = String(request.query ?? '').trim();
  if (!query) return json(400, { error: 'invalid_request', message: 'The search query is empty.' });

  const advanced = request.search_depth === 'advanced';
  const tool = advanced ? 'proxy_parallel_advanced' : 'proxy_parallel';
  const reservation = await reserveToolProxyCredits(accountId, tool, `Web search (Parallel): ${service.name} ${subPath}`);
  const refund = (reason: string) =>
    refundToolReservation(reservation, reason).catch((error) =>
      logger.error(`[PROXY] Tool reservation refund failed: ${String(error).slice(0, 200)}`),
    );

  const started = Date.now();
  const outgoing = parallelRequest(request, new Date(started));
  const wantImages = request.include_images === true;
  const imageSearch = wantImages
    ? images(query, outgoing.advanced_settings.max_results, request.include_image_descriptions === true)
    : Promise.resolve([]);

  let upstream: Response;
  try {
    upstream = await timeUpstream(() =>
      fetch(`${config.PARALLEL_API_URL}/v1/search`, {
        method: 'POST',
        headers: { 'x-api-key': config.PARALLEL_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(outgoing),
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      }),
    );
  } catch (error) {
    await refund('Tool reservation refund after a failed web search (Parallel)');
    logger.error(`[PROXY] parallel search failed: ${error instanceof Error ? error.name : 'error'}`);
    return json(503, {
      error: 'tool_unavailable',
      service: 'parallel',
      upstream_status: null,
      message: 'Web search is unavailable right now: its search service did not answer. Try again shortly.',
    });
  }

  if (!upstream.ok) {
    await refund(`Tool reservation refund after upstream error: parallel ${upstream.status}`);
    // The status only: Parallel's error text can quote the query, and the query is customer data.
    await upstream.body?.cancel().catch(() => {});
    if (ACCOUNT_REFUSALS.has(upstream.status)) {
      logger.error(`[PROXY] parallel refused Kortix's key: upstream ${upstream.status}`, { upstream_status: upstream.status });
      const fallback = await serveWebFallback(service, subPath, body, `parallel ${upstream.status}`);
      if (fallback) return fallback;
      return json(503, {
        error: 'tool_unavailable',
        service: 'parallel',
        upstream_status: upstream.status,
        message:
          "Web search is unavailable right now: Kortix's account with the provider is over its usage limit. " +
          'This is not a limit on your account, and there is nothing to change on your side.',
      });
    }
    if (upstream.status === 400 || upstream.status === 422) {
      return json(400, { error: 'invalid_request', message: 'The search service refused this search.' });
    }
    logger.warn(`[PROXY] parallel upstream ${upstream.status} on POST /v1/search`, { upstream_status: upstream.status });
    return json(502, {
      error: 'tool_unavailable',
      service: 'parallel',
      upstream_status: upstream.status,
      message: 'Web search is unavailable right now: its search service failed. Try again shortly.',
    });
  }

  const data = (await upstream.json().catch(() => null)) as { results?: ParallelResult[] } | null;
  if (!data) {
    await refund('Tool reservation refund after an unreadable web search answer (Parallel)');
    return json(502, { error: 'tool_unavailable', service: 'parallel', upstream_status: upstream.status, message: 'Web search answered nothing readable.' });
  }
  const results = tavilyResults(data.results, outgoing.advanced_settings.max_results);
  const found = await imageSearch;
  logger.info(`[PROXY] ${service.name} ${subPath} served by parallel`, { backend: 'parallel', results: results.length, mode: outgoing.mode });
  const response = Response.json({
    query,
    results,
    ...(wantImages ? { images: found } : {}),
    response_time: (Date.now() - started) / 1000,
  });
  response.headers.set('X-Kortix-Backend', 'parallel');
  return response;
}
