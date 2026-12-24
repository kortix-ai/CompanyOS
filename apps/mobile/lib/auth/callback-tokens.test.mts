import test from 'node:test';
import assert from 'node:assert/strict';

import { readCallbackError, readCallbackTokens } from './callback-tokens.ts';

test('readCallbackTokens reads tokens from the hash fragment', () => {
  assert.deepEqual(
    readCallbackTokens('kortix://auth/callback?state=s1#access_token=a1&refresh_token=r1'),
    { access_token: 'a1', refresh_token: 'r1' },
  );
});

test('readCallbackTokens reads tokens from the query string (web handoff bounce)', () => {
  assert.deepEqual(
    readCallbackTokens(
      'kortix://auth/callback?mobile_callback=1&state=s1&access_token=a1&refresh_token=r1',
    ),
    { access_token: 'a1', refresh_token: 'r1' },
  );
});

test('readCallbackTokens returns null when the refresh token is missing', () => {
  assert.equal(readCallbackTokens('kortix://auth/callback?state=s1#access_token=a1'), null);
  assert.equal(readCallbackTokens('kortix://auth/callback?state=s1&access_token=a1'), null);
});

test('readCallbackTokens returns null for a string that is not a URL', () => {
  assert.equal(readCallbackTokens('not a url'), null);
});

test('readCallbackError reads error and error_description from query or hash', () => {
  assert.deepEqual(
    readCallbackError(
      'kortix://auth/callback?error=access_denied&error_code=otp_expired&error_description=Email+link+expired',
    ),
    {
      error: 'access_denied',
      errorCode: 'otp_expired',
      errorDescription: 'Email link expired',
    },
  );
  assert.deepEqual(
    readCallbackError(
      'kortix://auth/callback#error=server_error&error_description=Signup%20disabled',
    ),
    {
      error: 'server_error',
      errorCode: null,
      errorDescription: 'Signup disabled',
    },
  );
  assert.equal(readCallbackError('kortix://auth/callback?code=c1&state=s1'), null);
});
