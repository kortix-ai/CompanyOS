/**
 * Who holds the request pool's connections when it saturates.
 *
 * Prod, 2026-12-21 and 2026-12-22: for one to four minutes, nearly every API
 * route waited 15–25 s in its `db` stage and answered 503 at the request
 * deadline. The database logged no slow statement, lock wait or timeout, and
 * routes without a database call stayed fast. The connections of the pool
 * (`POOL_SIZE` per process) were held, and no log said by what: a request's
 * `db` time includes its wait for a connection, and work outside a request
 * logs no timing at all.
 *
 * Every pool operation (a statement, or a transaction from BEGIN to COMMIT)
 * registers here with the route that issued it, or `background`. When at least
 * `POOL_SIZE` operations have each been in flight for `HELD_MS`, every
 * connection is taken or queued for: one warn line per `LOG_EVERY_MS` names
 * the operations in flight, oldest first. The oldest hold the connections; the
 * newer ones wait behind them.
 */
import { DEFAULT_DB_POOL_MAX } from '@kortix/db/connection-defaults';
import type { DbOperationKind } from '@kortix/db';
import { config } from '../config';
import { logger } from '../lib/logger';
import { getRequestContext, runOutsideRequestContext } from '../lib/request-context';
import { API_INSTANCE } from './instance';

/** The main pool's size, read as `@kortix/db` reads it. */
export const POOL_SIZE = Number.parseInt(config.DB_POOL_MAX, 10) || DEFAULT_DB_POOL_MAX;
/** An operation in flight this long has a connection or waits for one (the `db_pool_wait_suspected` bound). */
const HELD_MS = 1_000;
const LOG_EVERY_MS = 30_000;
/** Holder groups in one line: enough to name every connection of the pool. */
const MAX_GROUPS = 10;

interface Operation {
  label: string;
  kind: DbOperationKind;
  startedAt: number;
}

interface HolderGroup {
  label: string;
  kind: DbOperationKind;
  n: number;
  oldest_ms: number;
}

interface DbHoldersDeps {
  poolSize: number;
  now: () => number;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

export function createDbHolders({ poolSize, now, warn }: DbHoldersDeps) {
  // replica-local: the operations of this process's own pool; another replica's are another pool.
  const operations = new Set<Operation>();
  let loggedAt = Number.NEGATIVE_INFINITY;

  const logIfSaturated = (at: number) => {
    if (operations.size < poolSize || at - loggedAt < LOG_EVERY_MS) return;
    const held = [...operations].filter((op) => at - op.startedAt >= HELD_MS).length;
    if (held < poolSize) return;
    loggedAt = at;
    const groups = new Map<string, HolderGroup>();
    for (const op of operations) {
      const key = `${op.kind} ${op.label}`;
      const age = Math.round(at - op.startedAt);
      const group = groups.get(key);
      if (group) {
        group.n += 1;
        group.oldest_ms = Math.max(group.oldest_ms, age);
      } else {
        groups.set(key, { label: op.label, kind: op.kind, n: 1, oldest_ms: age });
      }
    }
    const holders = [...groups.values()].sort((a, b) => b.oldest_ms - a.oldest_ms).slice(0, MAX_GROUPS);
    warn('[db-pool] saturated', {
      pool_size: poolSize,
      inflight: operations.size,
      held,
      oldest_ms: holders[0]?.oldest_ms ?? 0,
      holders,
    });
  };

  return {
    /** Register one operation; the returned function settles it (idempotent). */
    track(label: string, kind: DbOperationKind): () => void {
      const op: Operation = { label, kind, startedAt: now() };
      operations.add(op);
      logIfSaturated(op.startedAt);
      return () => {
        operations.delete(op);
      };
    },
  };
}

const ID_SEGMENT = /\d/;

/** `METHOD /path` of the current request with every id segment as `:id`, or `background`. */
export function holderLabel(): string {
  const ctx = getRequestContext();
  if (!ctx) return 'background';
  // The sandbox proxy passes any path through to the box: keep only the box segment.
  const segments = ctx.path.split('/').filter(Boolean).slice(0, ctx.path.startsWith('/v1/p/') ? 3 : 6);
  const path = segments.map((s) => (s.length >= 8 && ID_SEGMENT.test(s) ? ':id' : s)).join('/');
  return `${ctx.method} /${path}`;
}

const dbHolders = createDbHolders({
  poolSize: POOL_SIZE,
  now: () => performance.now(),
  // Outside the request scope: the line must not carry the fields of whichever request happened to trigger it.
  warn: (message, fields) => runOutsideRequestContext(() => logger.warn(message, { ...fields, instance: API_INSTANCE })),
});

/** The request pool's `onQuery` hook: register one operation under the current request's route. */
export function trackDbOperation(kind: DbOperationKind): () => void {
  return dbHolders.track(holderLabel(), kind);
}
