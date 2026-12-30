import { and, eq } from 'drizzle-orm';
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { logger } from '../../lib/logger';
import { config } from '../../config';
import { db } from '../../shared/db';
import { platinumFetch } from '../../shared/platinum';
import { providerRelayIdentity } from '../../shared/provider-relay-context';
import { pinnedEgressIps } from './sandbox-egress-pin';

/** Written only by the controlled enrollment path, never by guest callbacks. */
export const PLATINUM_SECRET_RELAY_ENROLLED = 'platinum_secret_relay_v1';

type SourceVerdict =
  | { ok: true }
  | { ok: false; code: 'sandbox_egress_mismatch' | 'provider_relay_required' | 'provider_relay_mismatch'; status: 403 }
  | { ok: false; code: 'provider_relay_unavailable'; status: 503 };

/** Both transports share source admission; their existing PAT and policy gates remain intact. */
export async function verifySecretRelaySource(
  sessionId: string,
  projectId: string,
  request: Request,
  seen: string | null,
): Promise<SourceVerdict> {
  const [session] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId))).limit(1);
  const [row] = await db.select({
    metadata: sessionSandboxes.metadata,
    externalId: sessionSandboxes.externalId,
    provider: sessionSandboxes.provider,
    projectId: sessionSandboxes.projectId,
    status: sessionSandboxes.status,
  }).from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId)).limit(1);
  const identity = providerRelayIdentity(request);
  const enrolled = session?.metadata?.[PLATINUM_SECRET_RELAY_ENROLLED] === true;
  if (identity) {
    if (!session || row?.provider !== 'platinum' || row.externalId !== identity.sandboxId ||
      row.projectId !== projectId || row.status !== 'active') {
      return { ok: false, code: 'provider_relay_mismatch', status: 403 };
    }
    try {
      request.signal.throwIfAborted();
      const response = await platinumFetch(`/v1/sandboxes/${encodeURIComponent(identity.sandboxId)}/kortix-relay/verify`, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]),
        body: JSON.stringify({ v: 1, agent_instance_id: identity.agentInstanceId, generation: identity.generation }),
      });
      await response.body?.cancel();
      request.signal.throwIfAborted();
      if (response.status === 200) return { ok: true };
      if (response.status === 409) return { ok: false, code: 'provider_relay_mismatch', status: 403 };
    } catch {
      // Failed admission never falls back to the guest address or historical pins.
    }
    return { ok: false, code: 'provider_relay_unavailable', status: 503 };
  }
  if (enrolled) return { ok: false, code: 'provider_relay_required', status: 403 };
  const pins = pinnedEgressIps(row?.metadata);
  if (!pins.length || (seen !== null && pins.includes(seen.trim()))) return { ok: true };
  logger.warn('[secret-relay] source refused', { reason: 'legacy_pin_mismatch', enforced: config.KORTIX_SANDBOX_EGRESS_PIN_ENFORCED });
  if (!config.KORTIX_SANDBOX_EGRESS_PIN_ENFORCED) return { ok: true };
  return { ok: false, code: 'sandbox_egress_mismatch', status: 403 };
}
