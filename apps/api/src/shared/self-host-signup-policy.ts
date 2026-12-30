import { selfHostSignupPolicy } from '@kortix/db';
import { config } from '../config';
import { db, hasDatabase } from './db';
import { selfHostOperatorAllowlist } from './self-host-operator';

export type SelfHostSignupMode = 'open' | 'invite' | 'closed';

export interface ResolvedSelfHostSignupPolicy {
  signupMode: SelfHostSignupMode;
  reservedEmails: string[];
}

/**
 * Resolves the self-host sign-up policy to persist from env/config.
 *
 * Returns null on Kortix cloud (neither KORTIX_SIGNUP_MODE nor
 * KORTIX_PLATFORM_ADMIN_EMAILS is configured). When operator emails are
 * configured without an explicit KORTIX_SIGNUP_MODE, defaults to `'invite'` so
 * operator addresses are still reserved and public uninvited sign-ups are not
 * opened unintentionally.
 */
export function resolveSelfHostSignupPolicy(
  signupMode: SelfHostSignupMode | undefined = config.KORTIX_SIGNUP_MODE,
  rawAdminEmails = process.env.KORTIX_PLATFORM_ADMIN_EMAILS,
): ResolvedSelfHostSignupPolicy | null {
  const reservedEmails = selfHostOperatorAllowlist(rawAdminEmails);
  if (!signupMode && reservedEmails.length === 0) return null;
  return {
    signupMode: signupMode ?? 'invite',
    reservedEmails,
  };
}

/**
 * Writes the self-host sign-up policy that the auth service's
 * before-user-created hook reads (kortix.before_user_created_hook). Each API
 * process writes it at boot, so `kortix self-host env set KORTIX_SIGNUP_MODE=…`
 * or a changed KORTIX_PLATFORM_ADMIN_EMAILS takes effect with the API roll. The
 * operator addresses are reserved: nobody can claim one by signing up, so an
 * allowlisted address without an account can no longer be taken over on an
 * instance without email confirmation.
 *
 * Returns false when there is nothing to write: both KORTIX_SIGNUP_MODE and
 * KORTIX_PLATFORM_ADMIN_EMAILS unset (Kortix cloud) or no database.
 */
export async function syncSelfHostSignupPolicy(): Promise<boolean> {
  if (!hasDatabase) return false;
  const policy = resolveSelfHostSignupPolicy();
  if (!policy) return false;
  const { signupMode, reservedEmails } = policy;
  await db
    .insert(selfHostSignupPolicy)
    .values({ id: true, signupMode, reservedEmails, updatedAt: new Date() })
    .onConflictDoUpdate({ target: selfHostSignupPolicy.id, set: { signupMode, reservedEmails, updatedAt: new Date() } });
  return true;
}
