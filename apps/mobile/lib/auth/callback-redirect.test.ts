/**
 * Supabase compares every `kortix://` address the app hands it with its
 * Redirect URLs. In those patterns `.` and `/` are separators that `*` never
 * crosses, and a mismatch is silent: Supabase signs the person in on the web
 * site instead and the app stays signed out.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import { storage as store } from '@/stores/in-memory-async-storage';

mock.module('./oauth-admission', () => ({ armOAuthAdmission: () => {} }));

const { consumeAuthCallbackPkce, createAuthCallbackRedirect, createAuthCallbackState } = await import('./callback-state');

beforeEach(() => store.clear());

/** The strict pattern `kortix://auth/callback*`, as GoTrue reads it. */
const ALLOWED = /^kortix:\/\/auth\/callback[^./]*$/;

test.each([
  ['Google', undefined],
  ['emailed sign-in link', { terms_accepted: 'true' }],
  ['password reset', { type: 'recovery' }],
])('%s returns to an address Supabase accepts', async (_name, params) => {
  for (let i = 0; i < 50; i++) expect(await createAuthCallbackRedirect(params)).toMatch(ALLOWED);
});

test('a direct callback state is accepted back once and needs no handoff verifier', async () => {
  const state = new URL(await createAuthCallbackRedirect(undefined, { admission: true })).searchParams.get('state');
  expect(await consumeAuthCallbackPkce(state)).toEqual({ ok: true, admission: true, codeVerifier: null });
  expect((await consumeAuthCallbackPkce(state)).ok).toBe(false);
});

test('a web-handoff state minted after a direct redirect is the one that counts', async () => {
  const direct = new URL(await createAuthCallbackRedirect()).searchParams.get('state');
  const web = await createAuthCallbackState({ admission: true });
  expect(web).not.toBe(direct);
  expect((await consumeAuthCallbackPkce(web)).codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
});
