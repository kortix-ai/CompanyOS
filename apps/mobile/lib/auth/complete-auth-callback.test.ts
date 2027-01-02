import { afterEach, expect, mock, setSystemTime, test } from 'bun:test';
import { storage } from '@/stores/in-memory-async-storage';
import { authRedirect, mfaChallengeRequired } from './mfa';

type FirstFactor = Parameters<typeof mfaChallengeRequired>[0];
let session: FirstFactor = null;
let response: FirstFactor;
const exchangeCodeForSession = mock(async () => {
  session = response;
  return { data: { session }, error: null };
});
mock.module('@/api/supabase', () => ({ supabase: { auth: { exchangeCodeForSession } } }));
mock.module('@/api/config', () => ({ API_URL: 'http://localhost:13008/v1' }));

const { createAuthCallbackState } = await import('./callback-state');
const { completeAuthCallback } = await import('./complete-auth-callback');

afterEach(() => {
  session = null;
  storage.clear();
  setSystemTime();
  exchangeCodeForSession.mockClear();
});

function firstFactor(hasTotp: boolean): NonNullable<FirstFactor> {
  return {
    access_token: `e30.${Buffer.from(JSON.stringify({ aal: 'aal1' })).toString('base64url')}.fixture`,
    user: {
      id: 'fixture', aud: 'authenticated', created_at: '2026-01-01T00:00:00Z',
      app_metadata: {}, user_metadata: {},
      factors: hasTotp ? [{ id: 'fixture-factor', factor_type: 'totp', status: 'verified', created_at: '', updated_at: '' }] : [],
    },
  };
}

for (const [hasTotp, path] of [[true, '/auth/mfa'], [false, '/']] as const) {
  test(`a valid first-factor callback routes to ${path}, even when delivered twice`, async () => {
    response = firstFactor(hasTotp);
    const state = await createAuthCallbackState();
    const url = `kortix://auth/callback?code=fixture&state=${state}`;
    await expect(Promise.all([completeAuthCallback(url, state), completeAuthCallback(url, state)]))
      .resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(exchangeCodeForSession).toHaveBeenCalledTimes(1);
    expect(authRedirect({ segments: ['auth', 'callback'], isAuthenticated: !!session,
      mfaRequired: mfaChallengeRequired(session) })).toBe(path);
  });
}

for (const reason of ['invalid', 'expired']) {
  test(`an ${reason} callback does not reach the provider`, async () => {
    const state = await createAuthCallbackState({ ttlMs: 1000 });
    const callbackState = reason === 'invalid' ? 'wrong-state' : state;
    if (reason === 'expired') setSystemTime(Date.now() + 2000);
    const url = `kortix://auth/callback?code=fixture&state=${callbackState}`;
    const result = await completeAuthCallback(url, callbackState);
    expect(result).toEqual({ ok: false, message: 'This sign-in link has expired or is invalid. Please request a new one.' });
    expect(exchangeCodeForSession).not.toHaveBeenCalled();
  });
}
