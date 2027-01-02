/**
 * The `kortix://` address Supabase sends a sign-in back to. Pure, so the
 * release check (scripts/auth-redirect-check.mjs) sends the live server the
 * same address the app does.
 *
 * Supabase matches it against Redirect URLs, where `*` never crosses a `.` or
 * a `/`. A mismatch is silent: the sign-in ends on the web site and the app
 * stays signed out. Keep both characters out of the state and the params.
 */
export function randomState(): string {
  const bytes = new Uint8Array(24);
  const crypto = globalThis.crypto as Crypto | undefined;
  if (crypto?.getRandomValues) {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function buildAuthCallbackRedirect(
  state: string,
  params?: Record<string, string | boolean | undefined>
): string {
  const search = new URLSearchParams({ state });
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === false) continue;
    search.set(key, value === true ? 'true' : value);
  }
  return `kortix://auth/callback?${search.toString()}`;
}
