/** Coordinates the one-time exchange across browser and deep-link delivery. */
export type AuthCallbackResult = { ok: true } | { ok: false; message: string };

const activeExchanges = new Map<string, Promise<AuthCallbackResult>>();
const REPEAT_MS = 5_000;
let lastSuccess: { url: string; expiresAt: number } | null = null;

/** A second delivery joins the first one; it never consumes state or a code again. */
export function runAuthCallbackExchange(
  url: string,
  exchange: () => Promise<AuthCallbackResult>,
): Promise<AuthCallbackResult> {
  const active = activeExchanges.get(url);
  if (active) return active;
  if (lastSuccess?.url === url && Date.now() < lastSuccess.expiresAt) {
    return Promise.resolve({ ok: true });
  }
  const completion = Promise.resolve().then(exchange).then((result) => {
    // Remember only success, not the session. A later tap still goes through validation.
    if (result.ok) lastSuccess = { url, expiresAt: Date.now() + REPEAT_MS };
    return result;
  }).finally(() => { activeExchanges.delete(url); });
  activeExchanges.set(url, completion);
  return completion;
}

export function isAuthCallbackExchanging(): boolean {
  return activeExchanges.size > 0;
}

export async function waitForAuthCallbackExchange(): Promise<void> {
  while (activeExchanges.size > 0) await Promise.allSettled(activeExchanges.values());
}
