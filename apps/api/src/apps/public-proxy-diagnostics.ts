import { logger } from '../lib/logger';
import { runOutsideRequestContext } from '../lib/request-context';
import { logWindowDecision } from '../shared/log-window';

type AppIngressRefusal = 'app_starting' | 'revocation-unavailable' | 'edge-transport-overloaded';

/** Fixed reason keys only; counts are process-local and best-effort, not request totals. */
export function reportAppIngressRefusal(reason: AppIngressRefusal): void {
  const { log, suppressed } = logWindowDecision(`app ingress ${reason}`, Date.now());
  if (!log) return;
  // Aggregate diagnostics must not inherit request paths, identities or credentials.
  runOutsideRequestContext(() => logger.warn('App ingress unavailable', { reason, status: 503, suppressed }));
}
