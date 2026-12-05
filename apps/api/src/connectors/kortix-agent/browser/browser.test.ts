/**
 * The Browser connector: the decisions that are easy to get wrong. The sign-in
 * page a person may add, the one-browser lease, the per-call token that names
 * the account and the session, and the browser Kortix asks Platinum for.
 */
import { afterEach, describe, expect, test } from 'bun:test';

process.env.API_KEY_SECRET ||= 'browser-accounts-test-secret-0123456789abcdef';
// Config is read once, at import: name a Platinum org before anything loads it.
process.env.PLATINUM_API_URL = 'https://platinum.invalid';
process.env.PLATINUM_API_KEY = 'pt_test_browsers';

const { parseCountry, parseSiteUrl, defaultAccountLabel } = await import('./site');
const { agentLeaseMinutes, decideLease, holderFor } = await import('./lease');
const { mintBrowserCallToken, readBrowserCallToken } = await import('./call-token');
const platinum = await import('./platinum');
const { asAccountError } = await import('./accounts');

describe('the sign-in page of an account', () => {
  test('a public https site, with or without a scheme, keeps its start page and drops the fragment', () => {
    expect(parseSiteUrl('www.example.com/login#top')).toEqual({
      ok: true,
      origin: 'https://www.example.com',
      startUrl: 'https://www.example.com/login',
      host: 'www.example.com',
    });
    expect(parseSiteUrl('https://App.Example.COM')).toMatchObject({ ok: true, origin: 'https://app.example.com' });
  });

  test('http, a port, a sign-in in the URL, an IP, localhost and private suffixes are refused', () => {
    for (const bad of [
      'http://www.example.com',
      'https://www.example.com:8443',
      'https://me:pw@www.example.com',
      'https://10.0.0.7',
      'https://[::1]',
      'https://localhost',
      'https://intranet.local',
      'https://wiki.corp.internal',
      'https://site.test',
      'ftp://www.example.com',
      '',
      42,
    ]) {
      expect(parseSiteUrl(bad).ok).toBe(false);
    }
  });

  test('country: default US, any case, refusal of an unknown code; label defaults to the host', () => {
    expect(parseCountry(undefined)).toBe('US');
    expect(parseCountry('de')).toBe('DE');
    expect(parseCountry('XX')).toBeNull();
    expect(parseCountry(7)).toBeNull();
    expect(defaultAccountLabel('www.linkedin.com')).toBe('linkedin.com');
  });
});

describe('one browser per account', () => {
  const now = new Date('2026-12-05T10:00:00Z');
  const later = new Date('2026-12-05T10:30:00Z');
  const earlier = new Date('2026-12-05T09:30:00Z');

  test('a free or expired lease is free', () => {
    expect(decideLease({ leaseKind: null, leaseHolder: null, leaseExpiresAt: null, platinumBrowserId: null }, 'session:a', 'agent', now)).toEqual({ kind: 'free' });
    expect(decideLease({ leaseKind: 'agent', leaseHolder: 'session:b', leaseExpiresAt: earlier, platinumBrowserId: 'brw_1' }, 'session:a', 'agent', now)).toEqual({ kind: 'free' });
  });

  test('the holder gets its own browser back; anyone else, or the same holder in another role, is busy', () => {
    const row = { leaseKind: 'agent' as const, leaseHolder: 'session:a', leaseExpiresAt: later, platinumBrowserId: 'brw_1' };
    expect(decideLease(row, 'session:a', 'agent', now)).toEqual({ kind: 'mine', browserId: 'brw_1' });
    expect(decideLease(row, 'session:b', 'agent', now)).toEqual({ kind: 'busy', heldBy: 'agent', until: later });
    expect(decideLease({ ...row, leaseKind: 'connect', leaseHolder: 'user:u' }, 'user:u', 'agent', now)).toEqual({ kind: 'busy', heldBy: 'connect', until: later });
  });

  test('the holder is the session, else the person; lease length is clamped to 5 … 240 minutes', () => {
    expect(holderFor({ sessionId: 's1', userId: 'u1' })).toBe('session:s1');
    expect(holderFor({ sessionId: null, userId: 'u1' })).toBe('user:u1');
    expect(holderFor({ sessionId: null, userId: null })).toBeNull();
    expect(agentLeaseMinutes(undefined)).toBe(30);
    expect(agentLeaseMinutes(1)).toBe(5);
    expect(agentLeaseMinutes(10_000)).toBe(240);
    expect(agentLeaseMinutes('60')).toBe(30);
  });
});

describe('the per-call token', () => {
  const claims = {
    projectId: '11111111-1111-4111-8111-111111111111',
    connectorId: '22222222-2222-4222-8222-222222222222',
    connectionId: '33333333-3333-4333-8333-333333333333',
    sessionId: 'sess_1',
    userId: '44444444-4444-4444-8444-444444444444',
  };

  test('it names the account, the session and the person', () => {
    expect(readBrowserCallToken(mintBrowserCallToken(claims))).toEqual(claims);
    expect(readBrowserCallToken(mintBrowserCallToken({ ...claims, sessionId: null }))).toEqual({ ...claims, sessionId: null });
  });

  test('a changed payload, a foreign token and garbage are refused', () => {
    const token = mintBrowserCallToken(claims);
    const [body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), c: claims.projectId })).toString('base64url');
    expect(readBrowserCallToken(`${forged}.${mac}`)).toBeNull();
    expect(readBrowserCallToken('ka1.something.else')).toBeNull();
    expect(readBrowserCallToken('')).toBeNull();
  });
});

describe('the browser Kortix asks Platinum for', () => {
  afterEach(() => platinum.setPlatinumBrowsersFetchForTests(null));

  test('restricted CDP, the managed residential exit and fingerprint in the account country, deleted at its hard stop', async () => {
    const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    platinum.setPlatinumBrowsersFetchForTests(async (url, init) => {
      seen.push({ url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json({ id: 'brw_1', status: 'running', sandbox_id: 'sbx_1', cdp_url: 'wss://cdp.invalid/x' }, { status: 201 });
    });
    expect(platinum.browsersConfigured()).toBe(true);
    const browser = await platinum.createBrowser({ profileId: 'bpf_1', country: 'DE', maxDurationMinutes: 250, metadata: { kortix_project: 'p' }, idempotencyKey: 'kortix-agent-x-1', waitMs: 5_000 });
    expect(browser).toMatchObject({ id: 'brw_1', sandbox_id: 'sbx_1' });
    expect(seen[0]!.url).toBe('https://platinum.invalid/v1/browsers');
    expect(seen[0]!.headers['Idempotency-Key']).toBe('kortix-agent-x-1');
    expect(seen[0]!.body).toEqual({
      profile_id: 'bpf_1',
      cdp_access: 'restricted',
      proxy: { type: 'managed', country: 'DE' },
      fingerprint: { country: 'DE' },
      max_duration_minutes: 250,
      on_expire: 'delete',
      metadata: { kortix_project: 'p' },
    });
  });

  test('a create still starting is not a failure: Platinum still on it, or this call stopped waiting', async () => {
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'still running', code: 'in_progress' }, { status: 409 }));
    const input = { profileId: 'bpf_1', country: 'US', maxDurationMinutes: 25, metadata: {}, idempotencyKey: 'kortix-connect-x-2', waitMs: 50 };
    expect(platinum.stillStarting(await platinum.createBrowser(input).catch((e) => e))).toBe(true);
    platinum.setPlatinumBrowsersFetchForTests((_url, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })))));
    expect(platinum.stillStarting(await platinum.createBrowser(input).catch((e) => e))).toBe(true);
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'bad', code: 'bad_request' }, { status: 400 }));
    expect(platinum.stillStarting(await platinum.createBrowser(input).catch((e) => e))).toBe(false);
  });

  test('a sealed profile; "already gone" counts as deleted', async () => {
    const seen: { method: string; body: unknown }[] = [];
    platinum.setPlatinumBrowsersFetchForTests(async (_url, init) => {
      seen.push({ method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
      return init?.method === 'DELETE' ? Response.json({ error: 'not found', code: 'not_found' }, { status: 404 }) : Response.json({ id: 'bpf_9' }, { status: 201 });
    });
    expect(await platinum.createProfile({ name: 'kortix-x', metadata: {} })).toEqual({ id: 'bpf_9' });
    expect(seen[0]!.body).toMatchObject({ exportable: false });
    await platinum.deleteProfile('bpf_9');
    await platinum.deleteBrowser('brw_9');
  });

  test('Platinum refusals become refusals a person can act on, with no Platinum id in the text', async () => {
    platinum.setPlatinumBrowsersFetchForTests(async () =>
      Response.json({ error: 'buy credits first', code: 'residential_proxy_requires_payment' }, { status: 402 }),
    );
    const paid = asAccountError(await platinum.createBrowser({ profileId: 'bpf_1', country: 'US', maxDurationMinutes: 25, metadata: {}, idempotencyKey: 'kortix-connect-x-1', waitMs: 5_000 }).catch((e) => e));
    expect(paid).toMatchObject({ status: 402, code: 'browser_account_proxy_unavailable' });
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'exit gone', code: 'proxy_exit_unreachable' }, { status: 502 }));
    const exit = asAccountError(await platinum.createBrowser({ profileId: 'bpf_1', country: 'US', maxDurationMinutes: 25, metadata: {}, idempotencyKey: 'kortix-connect-x-1', waitMs: 5_000 }).catch((e) => e));
    expect(exit).toMatchObject({ status: 502, code: 'browser_account_exit_unreachable' });
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'slow down' }, { status: 429 }));
    expect(asAccountError(await platinum.mintCdpUrl('brw_01abc', 60).catch((e) => e))).toMatchObject({ status: 429, code: 'browser_account_capacity' });
    platinum.setPlatinumBrowsersFetchForTests(async () => Response.json({ error: 'boom' }, { status: 500 }));
    const failed = asAccountError(await platinum.saveProfile('brw_01abc', 'bpf_01def').catch((e) => e));
    expect(failed).toMatchObject({ status: 502, code: 'browser_account_platform_error' });
    expect(failed.message).not.toContain('brw_01abc');
  });
});
