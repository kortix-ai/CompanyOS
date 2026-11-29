import { describe, expect, test } from 'bun:test';
import {
  clientMetadataDocument,
  clientMetadataDocumentApplication,
  clientMetadataDocumentUrl,
} from './oauth2-client-metadata';

const CALLBACK = 'https://api.kortix.com/v1/connectors/oauth2/callback';
const DOCUMENT = 'https://api.kortix.com/v1/connectors/oauth2/client-metadata.json';

// Vercel's published authorization server metadata, read 2026-11-29. Its
// RFC 7591 endpoint answers Kortix with 400 invalid_redirect_uri: it
// registers only clients Vercel reviewed, and reads CIMD from anyone.
const VERCEL = {
  issuer: 'https://vercel.com',
  authorization_endpoint: 'https://vercel.com/oauth/authorize',
  token_endpoint: 'https://vercel.com/api/login/oauth/token',
  revocation_endpoint: 'https://vercel.com/api/login/oauth/token/revoke',
  registration_endpoint: 'https://vercel.com/api/login/oauth/register',
  token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  scopes_supported: ['openid', 'email', 'offline_access', 'profile'],
  client_id_metadata_document_supported: true,
};
const DISCOVERY = 'https://vercel.com/.well-known/oauth-authorization-server';
const serve = (metadata: Record<string, unknown>) => ({
  fetchImpl: async () => Response.json(metadata),
});
const registration = {
  registration_endpoint: VERCEL.registration_endpoint,
  discovery_url: DISCOVERY,
  token_url: VERCEL.token_endpoint,
  scopes: ['openid'],
  resource: 'https://mcp.vercel.com/',
};

describe('Kortix Client ID Metadata Document (CIMD)', () => {
  test('the document names itself as client_id and the callback as its one redirect URI', () => {
    expect(clientMetadataDocument(CALLBACK)).toEqual({
      client_id: DOCUMENT,
      client_name: 'Kortix',
      client_uri: 'https://kortix.com',
      redirect_uris: [CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  test('only an https, non-loopback API has a document a server can fetch', () => {
    expect(clientMetadataDocumentUrl(CALLBACK)).toBe(DOCUMENT);
    expect(clientMetadataDocumentUrl('http://api.example.test/v1/connectors/oauth2/callback')).toBeNull();
    expect(clientMetadataDocumentUrl('https://localhost:8008/v1/connectors/oauth2/callback')).toBeNull();
    expect(clientMetadataDocumentUrl('https://127.0.0.1/v1/connectors/oauth2/callback')).toBeNull();
  });

  test('a server that reads CIMD (Vercel) gets the document URL as a public client', async () => {
    expect(await clientMetadataDocumentApplication(registration, CALLBACK, serve(VERCEL))).toEqual({
      issuer: 'https://vercel.com',
      discovery_url: DISCOVERY,
      authorization_url: 'https://vercel.com/oauth/authorize',
      token_url: 'https://vercel.com/api/login/oauth/token',
      revocation_url: 'https://vercel.com/api/login/oauth/token/revoke',
      client_id: DOCUMENT,
      token_endpoint_auth_method: 'none',
      scopes: ['openid'],
      resource: 'https://mcp.vercel.com/',
    });
  });

  test("the server's own metadata decides: no CIMD flag, no authorization endpoint, no discovery URL, a loopback API, or another server's metadata or issuer → null", async () => {
    const { client_id_metadata_document_supported: _flag, ...noCimd } = VERCEL;
    expect(await clientMetadataDocumentApplication(registration, CALLBACK, serve(noCimd))).toBeNull();
    const { discovery_url: _url, ...noDiscovery } = registration;
    expect(await clientMetadataDocumentApplication(noDiscovery, CALLBACK, serve(VERCEL))).toBeNull();
    expect(
      await clientMetadataDocumentApplication(registration, 'http://localhost:8008/v1/connectors/oauth2/callback', serve(VERCEL)),
    ).toBeNull();
    const { authorization_endpoint: _authorize, ...noAuthorize } = VERCEL;
    expect(await clientMetadataDocumentApplication(registration, CALLBACK, serve(noAuthorize))).toBeNull();
    expect(
      await clientMetadataDocumentApplication({ ...registration, issuer: 'https://other.example.test' }, CALLBACK, serve(VERCEL)),
    ).toBeNull();
    // Another server's metadata never stands in for the one that refused.
    expect(
      await clientMetadataDocumentApplication({ ...registration, registration_endpoint: 'https://other.example.test/register' }, CALLBACK, serve(VERCEL)),
    ).toBeNull();
  });
});
