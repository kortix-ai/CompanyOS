import type { MiddlewareHandler } from 'hono';
import { createReadPermits } from '../shared/cost-read-guard';

// replica-local: both detail aliases share this process's request pool. Admit
// after authentication but before workspace authorization and profile reads.
// One read leaves room in the six-slot default pool for unrelated routes;
// zero waiters means expired requests cannot accumulate behind a slow read.
// Authentication's own reads remain outside this bound. Never key by a path id
// or reuse a principal's authorization result for another request.
const withDetailPermit = createReadPermits({
  limit: 1,
  maxWaiting: 0,
  message: 'Connector detail is busy on this server. Retry shortly.',
});

export const connectorDiscoveryAdmission: MiddlewareHandler = async (c, next) => {
  // Hono routes HEAD through GET. Writes and preflight keep their own contracts.
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
  // The deadline can answer before next() settles; only settlement releases.
  await withDetailPermit(next);
};
