#!/usr/bin/env node
// Asks the live Supabase whether it sends a sign-in back to the app.
//   node apps/mobile/scripts/auth-redirect-check.mjs [supabase-url]
//
// Supabase never reports a refused address: the sign-in just ends on the web
// site. A cancelled sign-in shows the decision without an account: start one
// with the app's own address, cancel it, and read where Supabase redirects.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { buildAuthCallbackRedirect, randomState } from '../lib/auth/callback-redirect.ts';

export const SUPABASE = 'https://supa.kortix.com';

async function redirectOf(url) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  const location = response.headers.get('location');
  if (!location) throw new Error(`Supabase sign-in check got HTTP ${response.status} and no redirect from ${url.pathname}`);
  return new URL(location);
}

export async function checkAuthRedirect(supabaseUrl = SUPABASE) {
  for (const params of [undefined, { terms_accepted: 'true' }, { type: 'recovery' }]) {
    const redirectTo = buildAuthCallbackRedirect(randomState(), params);
    const authorize = new URL('/auth/v1/authorize', supabaseUrl);
    authorize.search = new URLSearchParams({ provider: 'google', redirect_to: redirectTo }).toString();
    const state = (await redirectOf(authorize)).searchParams.get('state') ?? '';
    const cancel = new URL('/auth/v1/callback', supabaseUrl);
    cancel.search = new URLSearchParams({ error: 'access_denied', state }).toString();
    const back = await redirectOf(cancel);
    if (back.protocol !== 'kortix:') {
      throw new Error(
        `Supabase refuses ${redirectTo.split('?')[0]} and sends sign-ins to ${back.origin}: the app would stay signed out. ` +
          'Fix the address (lib/auth/callback-redirect.ts) or add kortix://** to Auth > Redirect URLs.',
      );
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  checkAuthRedirect(process.argv[2]).then(
    () => console.log('Supabase sends sign-ins back to the app.'),
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    },
  );
}
