import { RELAY_ERROR_HEADER, RELAY_VERSION, RELAY_VERSION_HEADER } from '@kortix/api-contract/secret-relay';
import type { Context } from 'hono';
import { config } from '../config';
import { TokenBucketRateLimiter } from '../shared/rate-limit';

const SESSION_REQS_PER_MIN = 120;
const SESSION_MAX_IN_FLIGHT = 8;

// replica-local: both transports share these buckets.
// ponytail: counts are per replica; use shared admission only if a fleet-wide ceiling is needed.
const workspaceLimiter = new TokenBucketRateLimiter('workspace_secret_egress_limit');
const sessionLimiter = new TokenBucketRateLimiter('session_secret_egress_limit');
// replica-local: release removes the last active slot for each key.
const workspaceInFlight = new Map<string, number>();
// replica-local: release removes the last active slot for each key.
const sessionInFlight = new Map<string, number>();

export class SecretEgressLimitError extends Error {
  readonly code: 'workspace_secret_egress_limit' | 'session_secret_egress_limit';

  constructor(scope: 'workspace' | 'session', readonly retryAfterSeconds: number) {
    super(`This ${scope} has hit its sandbox secret egress limit. Retry later.`);
    this.code = scope === 'workspace' ? 'workspace_secret_egress_limit' : 'session_secret_egress_limit';
  }

  response(c: Context, streaming = false) {
    if (streaming) {
      c.header(RELAY_ERROR_HEADER, this.code);
      c.header(RELAY_VERSION_HEADER, String(RELAY_VERSION));
    }
    c.header('Retry-After', String(this.retryAfterSeconds));
    return c.json({ error: this.message, code: this.code, retry_after_seconds: this.retryAfterSeconds }, 429);
  }
}

function releaseSlot(slots: Map<string, number>, key: string): void {
  const remaining = (slots.get(key) ?? 1) - 1;
  if (remaining > 0) slots.set(key, remaining);
  else slots.delete(key);
}

/** After authorization and request checks, before the first upstream hop. */
export function acquireSecretEgress(workspaceId: string, sessionId: string): () => void {
  const sessionKey = `${workspaceId}:${sessionId}`;
  const workspaceActive = workspaceInFlight.get(workspaceId) ?? 0;
  const sessionActive = sessionInFlight.get(sessionKey) ?? 0;
  const maxInFlight = config.KORTIX_SECRET_EGRESS_MAX_IN_FLIGHT;
  if (workspaceActive >= maxInFlight) throw new SecretEgressLimitError('workspace', 1);
  // Retain room for a second session even when an operator lowers the workspace budget.
  if (maxInFlight > 1 && sessionActive >= Math.min(SESSION_MAX_IN_FLIGHT, Math.floor(maxInFlight / 2))) {
    throw new SecretEgressLimitError('session', 1);
  }

  const workspaceRate = { limit: config.KORTIX_SECRET_EGRESS_REQS_PER_MIN, windowMs: 60_000 };
  const sessionRate = { limit: Math.min(SESSION_REQS_PER_MIN, Math.floor(workspaceRate.limit / 2)), windowMs: workspaceRate.windowMs };
  if (sessionRate.limit > 0) {
    const rate = sessionLimiter.check(sessionKey, sessionRate);
    if (!rate.allowed) throw new SecretEgressLimitError('session', Math.max(1, Math.ceil((rate.retryAfterMs ?? rate.resetMs) / 1000)));
  }
  const rate = workspaceLimiter.check(workspaceId, workspaceRate);
  if (!rate.allowed) {
    if (sessionRate.limit > 0) sessionLimiter.refund(sessionKey, sessionRate);
    throw new SecretEgressLimitError('workspace', Math.max(1, Math.ceil((rate.retryAfterMs ?? rate.resetMs) / 1000)));
  }

  workspaceInFlight.set(workspaceId, workspaceActive + 1);
  sessionInFlight.set(sessionKey, sessionActive + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseSlot(workspaceInFlight, workspaceId);
    releaseSlot(sessionInFlight, sessionKey);
  };
}
