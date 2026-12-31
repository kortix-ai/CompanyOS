import type { MiddlewareHandler } from 'hono';
import { createReadPermits } from '../shared/cost-read-guard';

// ponytail: one detail read per replica, also while a cold catalogue fetch runs. Raise `limit` if detail 429s show up without pool pressure.
const withDetailPermit = createReadPermits({
  limit: 1,
  maxWaiting: 0,
  message: 'Another connector detail is loading on this server. Retry shortly.',
});

/**
 * Admits one connector detail request at a time on this replica; any other
 * answers the retryable 429 at once, holding no connection. Each detail runs
 * the workspace gate, the authorization reads and the installed-profile read,
 * so a burst of them took every connection of the request pool. Mount it after
 * authentication (a bad credential still answers 401) and before the gate.
 */
export const admitConnectorDetail: MiddlewareHandler = (_c, next) => withDetailPermit(next);
