export type CallbackTokens = { access_token: string; refresh_token: string };

export type CallbackError = {
  error: string;
  errorCode: string | null;
  errorDescription: string | null;
};

function decodeDescription(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw.replace(/\+/g, ' ');
  }
}

function tokensFrom(params: URLSearchParams): CallbackTokens | null {
  const access_token = params.get('access_token');
  const refresh_token = params.get('refresh_token');
  return access_token && refresh_token ? { access_token, refresh_token } : null;
}

function errorFrom(params: URLSearchParams): CallbackError | null {
  const error = params.get('error');
  if (!error) return null;
  return {
    error,
    errorCode: params.get('error_code'),
    errorDescription: decodeDescription(params.get('error_description')),
  };
}

/**
 * Session tokens from an auth callback URL. Supabase's implicit flow puts them
 * in the hash fragment; the web registration handoff
 * (`/auth/mobile/callback`) puts them in the query string.
 */
export function readCallbackTokens(url: string): CallbackTokens | null {
  try {
    const parsed = new URL(url);
    return (
      tokensFrom(new URLSearchParams(parsed.hash.slice(1))) ?? tokensFrom(parsed.searchParams)
    );
  } catch {
    return null;
  }
}

/**
 * Provider or GoTrue error parameters from an auth callback URL (hash fragment
 * or query string).
 */
export function readCallbackError(url: string): CallbackError | null {
  try {
    const parsed = new URL(url);
    return (
      errorFrom(new URLSearchParams(parsed.hash.slice(1))) ?? errorFrom(parsed.searchParams)
    );
  } catch {
    return null;
  }
}
