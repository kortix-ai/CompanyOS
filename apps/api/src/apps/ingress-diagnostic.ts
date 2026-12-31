import { logger } from '../lib/logger';
import { logWindowDecision } from '../shared/log-window';

type Reason = 'revocation-unavailable' | 'edge-transport-overloaded' | 'app_starting';

// Fixed process-local keys only. Pending counts are best-effort, not traffic totals.
export function logAppIngressDiagnostic(reason: Reason): void {
  const decision = logWindowDecision(`apps:ingress:${reason}`, Date.now());
  if (decision.log) {
    logger.info('App ingress diagnostic', { reason, suppressed: decision.suppressed });
  }
}
