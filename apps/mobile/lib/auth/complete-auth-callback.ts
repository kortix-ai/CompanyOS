import { API_URL } from '@/api/config';
import { supabase } from '@/api/supabase';
import { log } from '@/lib/logger';
import { clearWebRegistrationHandoff, consumeAuthCallbackPkce, grantWebRegistrationHandoff } from './callback-state';
import { exchangeMobileHandoff, readMobileHandoffCode } from './mobile-handoff';
import { runAuthCallbackExchange } from './oauth-callback-sync';
import { isMobileRegistrationHandoffUrl } from './web-registration-handoff';

// Both callers validate the redirect destination before getting here.
export function completeAuthCallback(
  url: string,
  state: string | null,
  beforeExchange?: () => void,
) {
  return runAuthCallbackExchange(url, async () => {
    const handoffCode = readMobileHandoffCode(url);
    const params = new URL(url).searchParams;
    const code = params.get('code');
    if (!handoffCode && !code) {
      return { ok: false, message: 'Could not complete sign in. Please try again.' };
    }

    const callback = await consumeAuthCallbackPkce(state);
    if (!callback.ok || !state || (handoffCode && !callback.codeVerifier)) {
      return { ok: false, message: 'This sign-in link has expired or is invalid. Please request a new one.' };
    }

    if (isMobileRegistrationHandoffUrl(url)) await grantWebRegistrationHandoff();
    beforeExchange?.();

    const exchange = async () => {
      if (handoffCode && callback.codeVerifier) {
        const handoff = await exchangeMobileHandoff({
          apiUrl: API_URL,
          code: handoffCode,
          codeVerifier: callback.codeVerifier,
          state,
        });
        return handoff.session
          ? supabase.auth.setSession(handoff.session)
          : { data: { session: null }, error: handoff.error };
      }
      if (code) return supabase.auth.exchangeCodeForSession(code);
      return { data: { session: null }, error: null };
    };
    const { data: { session }, error } = await exchange().catch(async (error: unknown) => {
      await clearWebRegistrationHandoff();
      throw error;
    });
    if (error || !session) {
      await clearWebRegistrationHandoff();
      return { ok: false, message: error?.message || 'Could not complete sign in. Please try again.' };
    }

    if (params.get('terms_accepted') === 'true' && !session.user.user_metadata?.terms_accepted_at) {
      try {
        await supabase.auth.updateUser({ data: { terms_accepted_at: new Date().toISOString() } });
      } catch (error) {
        log.warn('Failed to save terms acceptance:', error);
      }
    }
    return { ok: true };
  });
}
