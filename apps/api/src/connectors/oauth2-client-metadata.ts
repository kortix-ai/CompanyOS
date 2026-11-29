import type { OAuth2ApplicationInput, OAuth2ClientRegistrationInput } from '@kortix/api-contract';
import { NATIVE_OAUTH2_CALLBACK_PATH } from './oauth2-callback-url';
import { type OAuth2LifecycleRuntime, fetchAuthorizationServerMetadata } from './oauth2-lifecycle';

/**
 * Kortix's OAuth Client ID Metadata Document (CIMD,
 * draft-ietf-oauth-client-id-metadata-document). An authorization server that
 * sets `client_id_metadata_document_supported` accepts this URL as the
 * client_id and reads the client from it: no registration. Vercel accepts
 * only reviewed clients through RFC 7591, and any client through CIMD.
 */
export const NATIVE_OAUTH2_CLIENT_METADATA_PATH = '/v1/connectors/oauth2/client-metadata.json';

/** The document's URL next to the callback: same origin, same base path. */
function clientMetadataUrlBeside(callbackUrl: string): string {
  const url = new URL(callbackUrl);
  const base = url.pathname.endsWith(NATIVE_OAUTH2_CALLBACK_PATH)
    ? url.pathname.slice(0, -NATIVE_OAUTH2_CALLBACK_PATH.length)
    : '';
  return `${url.origin}${base}${NATIVE_OAUTH2_CLIENT_METADATA_PATH}`;
}

/** The CIMD client_id for this deployment's callback, or null when an
 *  authorization server cannot fetch it (not https, or a loopback host). */
export function clientMetadataDocumentUrl(callbackUrl: string): string | null {
  try {
    const url = new URL(callbackUrl);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const loopback = host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);
    return url.protocol === 'https:' && !loopback ? clientMetadataUrlBeside(callbackUrl) : null;
  } catch {
    return null;
  }
}

/** The document served at `clientMetadataDocumentUrl`: its client_id is its own URL. */
export function clientMetadataDocument(callbackUrl: string) {
  return {
    client_id: clientMetadataUrlBeside(callbackUrl),
    client_name: 'Kortix',
    client_uri: 'https://kortix.com',
    redirect_uris: [callbackUrl],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

/**
 * The connection's application with Kortix's Client ID Metadata Document as
 * a public client (CIMD), or null. The authorization server's own metadata,
 * fetched here, must say it reads CIMD; the request's word is not enough.
 * Null too when no server can fetch the document (an http or loopback API).
 */
export async function clientMetadataDocumentApplication(
  registration: OAuth2ClientRegistrationInput,
  callbackUrl: string,
  runtime: OAuth2LifecycleRuntime,
): Promise<OAuth2ApplicationInput | null> {
  const clientId = clientMetadataDocumentUrl(callbackUrl);
  if (!clientId || !registration.discovery_url) return null;
  const metadata = await fetchAuthorizationServerMetadata(registration.discovery_url, runtime).catch(() => null);
  const { authorization_url: authorizationUrl, token_url: tokenUrl } = metadata?.application ?? {};
  if (!metadata?.client_id_metadata_document_supported || !authorizationUrl || !tokenUrl) return null;
  // The same server that refused the registration, not another one's
  // metadata: its registration endpoint, and the issuer discovery resolved.
  if (metadata.registration_endpoint !== registration.registration_endpoint) return null;
  if (registration.issuer && metadata.issuer !== registration.issuer) return null;
  return {
    ...(metadata.issuer ? { issuer: metadata.issuer } : {}),
    discovery_url: registration.discovery_url,
    authorization_url: authorizationUrl,
    token_url: tokenUrl,
    ...(metadata.application.revocation_url ? { revocation_url: metadata.application.revocation_url } : {}),
    client_id: clientId,
    token_endpoint_auth_method: 'none',
    ...(registration.scopes?.length ? { scopes: registration.scopes } : {}),
    ...(registration.resource ? { resource: registration.resource } : {}),
    ...(registration.audience ? { audience: registration.audience } : {}),
  };
}
