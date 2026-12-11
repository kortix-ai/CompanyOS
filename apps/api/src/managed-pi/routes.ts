/**
 * The daemon contract, answered for a `managed_pi` session.
 *
 * A session on the `managed_pi` provider has no kortixd: its runtime is a
 * Platinum Managed PI session. The provider's ingress points here
 * (`/internal/managed-pi/<external_id>`, providers/managed-pi/provider.ts), so
 * every caller that would reach the daemon — the `/v1/p` proxy, prompt
 * delivery, readiness, the event relay, the transcript reads — reaches these
 * routes instead, with the same paths, bodies and answers.
 *
 * Stage 1 answers: `/kortix/health`, `/kortix/runtime/pending`, `…/agents`,
 * `…/sessions/:root/prompt`, `…/sessions/:root/abort`, `…/log`,
 * `…/log/messages/:id` and `…/events?schema=v2`. Anything else answers
 * 501 `feature_not_supported`, as kortixd does for a capability it lacks.
 *
 * Auth: the session's service key (`session_sandboxes.config.serviceKey`) as
 * the bearer, the credential kortixd checks.
 */
import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import {
  RUNTIME_LOG_CAPABILITY,
  RUNTIME_STABLE_MESSAGE_ID_CAPABILITY,
  RUNTIME_TURNS_CAPABILITY,
} from '@kortix/api-contract/runtime-relay';
import { logger } from '../lib/logger';
import { serviceKeyForExternalId } from '../platform/service-key';
import { ManagedPiHttpError, managedPiFetch, managedPiJson, type ManagedPiSession } from '../platform/providers/managed-pi/client';
import { parseSse, rootThread, sseFrame, StreamTranslator, toSessionLogMessage, type MpMessage } from './translate';

/** The v2 stream's epoch: Managed PI keeps its numbering across sandboxes, so one epoch serves every connection. */
const EPOCH = 'managed-pi-1';
const HEARTBEAT_MS = 15_000;
const PAGE_DEFAULT = 50;
const PAGE_MAX = 200;

// replica-local: Kortix message ids by Managed PI message id, per session, as this
// replica admitted them. A miss shows the Managed PI id: correct, only not the
// id the sender's optimistic message carried.
const kortixIds = new Map<string, Map<string, string>>();
const KORTIX_IDS_MAX_SESSIONS = 2_000;
// replica-local: prompt message ids already admitted, per session (a retried delivery answers deduplicated).
const admitted = new Map<string, Set<string>>();

function rememberId(session: string, managedPiId: string, kortixId: string) {
  if (kortixIds.size >= KORTIX_IDS_MAX_SESSIONS && !kortixIds.has(session)) kortixIds.delete(kortixIds.keys().next().value!);
  let m = kortixIds.get(session);
  if (!m) kortixIds.set(session, (m = new Map()));
  m.set(managedPiId, kortixId);
  let a = admitted.get(session);
  if (!a) admitted.set(session, (a = new Set()));
  a.add(kortixId);
  if (admitted.size > KORTIX_IDS_MAX_SESSIONS) admitted.delete(admitted.keys().next().value!);
}

const idsOf = (session: string): ReadonlyMap<string, string> => kortixIds.get(session) ?? new Map();
const managedPiMessageId = (seq: number) => `msg_${String(seq).padStart(10, '0')}`;

async function authorized(externalId: string, header: string | undefined): Promise<boolean> {
  const got = header?.replace(/^Bearer\s+/i, '') ?? '';
  if (!got) return false;
  const want = await serviceKeyForExternalId(externalId).catch(() => undefined);
  if (!want) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

const sessionPath = (id: string) => `/v1/sessions/${encodeURIComponent(id)}`;

function upstreamError(err: unknown) {
  if (err instanceof ManagedPiHttpError) {
    return { status: err.status >= 500 ? 502 : err.status, body: { error: err.message, code: err.code ?? 'managed_pi_error' } };
  }
  return { status: 502, body: { error: err instanceof Error ? err.message : String(err), code: 'managed_pi_unreachable' } };
}

/** The session log page (`GET /kortix/runtime/log`): a page of the root thread, as kortixd answers it. */
async function logPage(
  externalId: string,
  q: { beforeSeq: number | null; afterSeq: number | null; limit: number },
  session: ManagedPiSession,
) {
  const query = new URLSearchParams({ limit: String(q.afterSeq !== null ? PAGE_MAX : q.limit) });
  if (q.beforeSeq !== null) query.set('before', String(q.beforeSeq));
  const page = await managedPiJson<{ data: MpMessage[]; has_more: boolean }>(`${sessionPath(externalId)}/messages?${query}`);
  const ids = idsOf(externalId);
  let messages = page.data.map((m) => toSessionLogMessage(m, externalId, ids));
  let hasMore = page.has_more;
  if (q.afterSeq !== null) {
    const after = messages.filter((m) => m.seq > q.afterSeq!);
    messages = after.slice(0, q.limit);
    hasMore = after.length > q.limit;
  }
  return {
    session: {
      schema: 'kortix.session/2',
      v: 1,
      session_id: externalId,
      title: null,
      created_at: session.created_at,
      harness: { current: 'pi', history: [] },
      selection: { agent: null, model: null },
      todos: [],
      pending: { questions: [], permissions: [] },
    },
    generation: 0,
    threads: [rootThread(externalId, session.created_at)],
    thread_id: externalId,
    messages,
    has_more: hasMore,
  };
}

const seqParam = (v: string | undefined): number | null => (v && /^\d+$/.test(v) ? Number(v) : null);

export const managedPiRuntimeApp = new Hono();

export function registerManagedPiRoutes(): void {
  const app = managedPiRuntimeApp;

  app.use('/:externalId/*', async (c, next) => {
    if (!(await authorized(c.req.param('externalId'), c.req.header('authorization')))) {
      return c.json({ error: 'unauthorized', code: 'unauthorized' }, 401);
    }
    await next();
  });

  // Readiness: ready once Platinum has the session's sandbox up, or stopped (a message wakes it).
  app.get('/:externalId/kortix/health', async (c) => {
    const id = c.req.param('externalId');
    let s: ManagedPiSession;
    try {
      s = await managedPiJson<ManagedPiSession>(sessionPath(id));
    } catch (err) {
      const e = upstreamError(err);
      return c.json(e.body, e.status as 502);
    }
    const ready = s.worker_status === 'ready' || s.worker_status === 'stopped';
    const failed = s.worker_status === 'failed';
    return c.json({
      daemon: 'ok',
      capabilities: [RUNTIME_LOG_CAPABILITY, RUNTIME_TURNS_CAPABILITY, RUNTIME_STABLE_MESSAGE_ID_CAPABILITY, 'session.log.v2'],
      status: ready ? 'ok' : failed ? 'error' : 'starting',
      runtimeReady: ready,
      boot_error: failed ? s.error ?? 'the managed session failed' : null,
      harness: {
        id: 'pi',
        version: 'managed-pi',
        state: ready ? 'ok' : failed ? 'error' : 'starting',
        ready,
        error: failed ? s.error ?? 'the managed session failed' : null,
        session: { id, required: true, root_thread_id: ready ? id : null },
      },
      managed_pi: { worker_status: s.worker_status, status: s.status },
    });
  });

  app.get('/:externalId/kortix/runtime/pending', async (c) => {
    const id = c.req.param('externalId');
    try {
      const s = await managedPiJson<ManagedPiSession>(sessionPath(id));
      return c.json({ statuses: { [id]: s.status === 'running' ? 'busy' : 'idle' }, permissions: [], questions: [] });
    } catch (err) {
      const e = upstreamError(err);
      return c.json(e.body, e.status as 502);
    }
  });

  // The agent's roster: one agent, the session's own. A named agent is dropped by the caller.
  app.get('/:externalId/kortix/runtime/agents', (c) => c.json({ agents: [] }));

  app.post('/:externalId/kortix/runtime/sessions/:root/prompt', async (c) => {
    const id = c.req.param('externalId');
    if (c.req.param('root') !== id) return c.json({ error: 'not the session root' }, 404);
    const body = (await c.req.json().catch(() => null)) as { message_id?: unknown; parts?: unknown } | null;
    const parts = Array.isArray(body?.parts) ? (body!.parts as Array<Record<string, unknown>>) : null;
    if (!parts?.length) return c.json({ error: 'parts must be a non-empty array' }, 400);
    const messageId = typeof body?.message_id === 'string' && body.message_id ? body.message_id : null;
    if (messageId && admitted.get(id)?.has(messageId)) return c.json({ deduplicated: true }, 200);
    const text = parts
      .map((p) => (p.type === 'text' && typeof p.text === 'string' ? p.text : p.type === 'file' ? `[attachment: ${String(p.filename ?? p.url ?? 'file')}]` : ''))
      .filter(Boolean)
      .join('\n');
    if (!text) return c.json({ error: 'the prompt has no text' }, 400);
    try {
      const res = await managedPiJson<{ data: Array<{ seq: number }> }>(`${sessionPath(id)}/events`, {
        method: 'POST',
        body: JSON.stringify({ events: [{ type: 'user.message', content: [{ type: 'text', text }] }] }),
        signal: AbortSignal.timeout(150_000),
      });
      const seq = res.data?.[0]?.seq;
      const kortixId = messageId ?? (seq ? managedPiMessageId(seq) : null);
      if (seq && kortixId) rememberId(id, managedPiMessageId(seq), kortixId);
      return c.json({ message_id: kortixId }, 202);
    } catch (err) {
      // Platinum is waking or building the session's sandbox: not ready yet, the caller retries.
      if (err instanceof ManagedPiHttpError && (err.code === 'session_busy' || err.code === 'session_not_ready' || err.status === 503)) {
        c.header('X-Kortix-Boot-Phase', 'managed_pi_waking');
        return c.json({ code: 'runtime_not_ready', phase: 'managed_pi_waking', error: err.message }, 503);
      }
      logger.warn('[managed-pi] prompt not delivered', { externalId: id, error: err instanceof Error ? err.message : String(err) });
      const e = upstreamError(err);
      return c.json(e.body, e.status as 502);
    }
  });

  app.post('/:externalId/kortix/runtime/sessions/:root/abort', async (c) => {
    const id = c.req.param('externalId');
    if (c.req.param('root') !== id) return c.json({ error: 'not the session root' }, 404);
    try {
      await managedPiJson(`${sessionPath(id)}/events`, { method: 'POST', body: JSON.stringify({ events: [{ type: 'user.interrupt' }] }) });
      return c.json(true, 200);
    } catch (err) {
      // A stopped session has nothing to abort.
      if (err instanceof ManagedPiHttpError && err.status === 409) return c.json(true, 200);
      const e = upstreamError(err);
      return c.json(e.body, e.status as 502);
    }
  });

  app.get('/:externalId/kortix/runtime/log', async (c) => {
    const id = c.req.param('externalId');
    const thread = c.req.query('thread')?.trim();
    if (thread && thread !== id) return c.json({ error: 'unknown thread' }, 404);
    const limitRaw = Number(c.req.query('limit') ?? PAGE_DEFAULT);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), PAGE_MAX) : PAGE_DEFAULT;
    try {
      const s = await managedPiJson<ManagedPiSession>(sessionPath(id));
      return c.json(await logPage(id, { beforeSeq: seqParam(c.req.query('before_seq')), afterSeq: seqParam(c.req.query('after_seq')), limit }, s));
    } catch (err) {
      const e = upstreamError(err);
      return c.json(e.body, e.status as 502);
    }
  });

  app.get('/:externalId/kortix/runtime/log/messages/:messageId', async (c) => {
    const id = c.req.param('externalId');
    const wanted = c.req.param('messageId');
    try {
      const page = await managedPiJson<{ data: MpMessage[] }>(`${sessionPath(id)}/messages?limit=${PAGE_MAX}`);
      const ids = idsOf(id);
      const hit = page.data.find((m) => m.id === wanted || ids.get(m.id) === wanted);
      return hit ? c.json(toSessionLogMessage(hit, id, ids)) : c.json({ error: 'unknown message' }, 404);
    } catch (err) {
      const e = upstreamError(err);
      return c.json(e.body, e.status as 502);
    }
  });

  // The v2 runtime stream, from Managed PI's message stream.
  app.get('/:externalId/kortix/runtime/events', async (c) => {
    const id = c.req.param('externalId');
    const schema = c.req.query('schema') || 'v1';
    if (schema !== 'v2') return c.json({ error: 'this runtime serves the v2 stream only', code: 'feature_not_supported', supported: ['v2'] }, 400);
    const since = seqParam(c.req.query('since'));
    let s: ManagedPiSession;
    try {
      s = await managedPiJson<ManagedPiSession>(sessionPath(id));
    } catch (err) {
      const e = upstreamError(err);
      return c.json(e.body, e.status as 502);
    }
    const head = s.last_event_seq ?? 0;
    const after = since !== null && c.req.query('epoch') === EPOCH ? Math.min(since, head) : head;
    const upstream = new AbortController();
    const signal = c.req.raw.signal;
    signal.addEventListener('abort', () => upstream.abort(), { once: true });
    const t = new StreamTranslator(id, head, idsOf(id));
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        let closed = false;
        const write = (text: string) => {
          if (closed) return;
          try {
            ctrl.enqueue(enc.encode(text));
          } catch {
            closed = true;
          }
        };
        const end = () => {
          if (closed) return;
          closed = true;
          clearInterval(beat);
          upstream.abort();
          try {
            ctrl.close();
          } catch {
            // closed already
          }
        };
        write(sseFrame(t.hello(EPOCH, since)));
        write(sseFrame(t.status(s.status === 'running')));
        const beat = setInterval(() => write(sseFrame(t.heartbeat())), HEARTBEAT_MS);
        signal.addEventListener('abort', end, { once: true });
        try {
          const res = await managedPiFetch(`${sessionPath(id)}/events/stream?view=messages&deltas=true&after=${after}`, { signal: upstream.signal });
          if (!res.ok || !res.body) throw new Error(`Managed PI stream ${res.status}`);
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          const buf = { text: '' };
          for (;;) {
            const { value, done } = await reader.read();
            if (done || closed) break;
            buf.text += dec.decode(value, { stream: true });
            for (const rec of parseSse(buf)) {
              let data: Record<string, unknown>;
              try {
                data = JSON.parse(rec.data) as Record<string, unknown>;
              } catch {
                continue;
              }
              const frames =
                rec.event === 'message'
                  ? t.message(data as unknown as MpMessage)
                  : rec.event === 'agent.message_delta' && typeof data.delta === 'string'
                    ? t.delta(data.delta)
                    : [];
              for (const f of frames) write(sseFrame(f));
            }
          }
        } catch (err) {
          if (!signal.aborted) logger.warn('[managed-pi] runtime stream ended', { externalId: id, error: err instanceof Error ? err.message : String(err) });
        }
        // The upstream ended (a stopped session's stream ends when it wakes): the client reconnects with its cursor.
        end();
      },
      cancel() {
        upstream.abort();
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Kortix-Epoch': EPOCH,
      },
    });
  });

  // What a Managed PI session does not serve yet.
  app.all('/:externalId/*', (c) =>
    c.json({ error: `${c.req.method} ${c.req.path.replace(/^.*?\/kortix\//, '/kortix/')} is not served by a managed PI session yet`, code: 'feature_not_supported' }, 501),
  );
}
