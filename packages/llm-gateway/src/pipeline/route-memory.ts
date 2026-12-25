import { randomUUID } from 'node:crypto';
import type { AuthedPrincipal, GatewayAttemptFailure, UpstreamDescriptor } from '../domain';

/**
 * A caller's routed model that could not serve, and the fallback model that
 * did. While it is held, the caller's requests start at that fallback and try
 * the routed model last, so one session does not fail over again on every
 * request or flip between two models while the routed model is resting.
 */
export interface HeldRoute {
  fallbackModel: string;
  failure: GatewayAttemptFailure;
  /** The routed model is an own key or ChatGPT plan (billing `none`). */
  byok: boolean;
}

/** A ChatGPT plan's usage limit lasts days: probe the routed model again after this. */
export const MAX_HOLD_SECONDS = 600;
/** A transient upstream failure (429, 5xx, model busy) that a fallback answered. */
export const DISPATCH_HOLD_SECONDS = 60;
/**
 * ChatGPT logins that do not run the routed model: a plan that ended, not a busy
 * upstream. Under the 15 minutes the API ranks such a login last, so the
 * gateway's next try renews that mark before it lapses.
 */
export const REFUSED_HOLD_SECONDS = 600;
/** A login that needs reconnection, or a model this deployment no longer serves. */
export const SETUP_HOLD_SECONDS = 60;
const MAX_ENTRIES = 20_000;

// ponytail: replica-local. Each gateway task learns a resting model on its own
// first failure, one extra attempt per task per hold. Shared state only if that
// cost is measured.
export function createRouteMemory(now: () => number = Date.now) {
  const held = new Map<string, HeldRoute & { until: number }>();
  return {
    hold(key: string, route: HeldRoute, seconds: number): void {
      held.delete(key);
      // Map iteration is insertion order: the first key is the oldest hold.
      if (held.size >= MAX_ENTRIES) held.delete(held.keys().next().value!);
      held.set(key, { ...route, until: now() + Math.min(seconds, MAX_HOLD_SECONDS) * 1000 });
    },
    recall(key: string): HeldRoute | undefined {
      const route = held.get(key);
      if (route && route.until > now()) return route;
      held.delete(key);
      return undefined;
    },
    release(key: string): void {
      held.delete(key);
    },
  };
}

export type RouteMemory = ReturnType<typeof createRouteMemory>;

/** A process-local opaque id for one login credential: the same key keeps its id, a new or reconnected key gets a new one. */
const loginIds = new Map<string, string>();
function loginId(apiKey: string): string {
  let id = loginIds.get(apiKey);
  if (id === undefined) {
    id = randomUUID();
    loginIds.set(apiKey, id);
  }
  return id;
}

/** One session (else one gateway key, else one user) in one project, per routed model. */
export function routeMemoryKey(principal: AuthedPrincipal, routeModel: string): string {
  const caller = principal.sessionId ?? principal.keyId ?? principal.userId;
  return [principal.accountId, principal.projectId ?? '', caller, routeModel].join('\u0000');
}

/**
 * The ChatGPT logins a routed model resolved to in one project, whichever
 * session asks. Keyed on the credentials themselves, so a login that is
 * reconnected, added or removed is tried at once. Null when a candidate is not
 * a pooled login: only those are refused for the account, not for the request.
 */
export function refusedLoginsKey(
  principal: AuthedPrincipal,
  routeModel: string,
  candidates: readonly UpstreamDescriptor[],
): string | null {
  if (!candidates.length || !candidates.every((candidate) => candidate.poolSecretId)) return null;
  const logins = candidates.map((candidate) => loginId(candidate.apiKey)).sort().join(',');
  return ['logins', principal.accountId, principal.projectId ?? '', logins, routeModel].join('\u0000');
}
