'use client';

import { uiRoutes } from '@kortix/ui';
import { invalidateAccountState } from '@kortix/ui/internal/billing/index';
import { errorToast, infoToast, successToast } from '@kortix/ui/toast';
import { useQueryClient } from '@tanstack/react-query';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef } from 'react';

import { refreshModelAvailability, stripParam } from '@/features/billing/billing-return';
import { useTranslations } from '@/i18n/use-translations';
import { fireConfetti } from '@/lib/confetti';
import {
  SIGNUP_TRIAL_CANCELED_PARAM,
  SIGNUP_TRIAL_PARAM,
  finishSignupTrialReturn,
  openSignupTrialCheckout,
} from './signup-trial';

/**
 * Back from the signup trial's Checkout, on `/workspaces/<id>` (KRTX-5516).
 *
 * `?signup_trial=<account>`: confetti at once, then, once the server has the
 * trial, straight into the onboarding chat with the kickoff sent (one chat
 * per workspace, `startOnboardingChat`). Nothing waits on the celebration,
 * and `fireConfetti` honours reduced motion. The param stays until the chat
 * starts: a trial still pending or a failed chat create keeps it, so a
 * reload tries again, and the toast's action tries again in place.
 * `?signup_trial_canceled=<account>`: the Checkout was left. Nothing started;
 * the param is stripped and the toast offers the trial again. Mount once,
 * app-wide, inside Suspense (it reads search params).
 */
export function SignupTrialReturnWatcher() {
  const t = useTranslations('signupTrial');
  const tFirstChat = useTranslations('firstChat');
  const searchParams = useSearchParams();
  const params = useParams<{ id?: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const handled = useRef<string | null>(null);

  useEffect(() => {
    const projectId = params?.id;
    const started = searchParams.get(SIGNUP_TRIAL_PARAM);
    const canceled = searchParams.get(SIGNUP_TRIAL_CANCELED_PARAM);
    const accountId = started ?? canceled;
    if (!projectId || !accountId || handled.current === accountId) return;
    handled.current = accountId;

    if (!started) {
      stripParam(SIGNUP_TRIAL_CANCELED_PARAM);
      infoToast(t('canceledTitle'), {
        description: t('canceledDescription'),
        duration: Infinity,
        actions: [{ label: t('startAction'), onClick: () => void openSignupTrialCheckout(projectId, accountId) }],
      });
      return;
    }

    fireConfetti();
    const retry = [{ label: t('retryAction'), onClick: () => finish() }];
    const finish = () =>
      void finishSignupTrialReturn(projectId, accountId, tFirstChat('kickoff'))
        .then((result) => {
          if (result.status === 'pending') {
            infoToast(t('pendingTitle'), { description: t('pendingDescription'), duration: Infinity, actions: retry });
            return;
          }
          invalidateAccountState(queryClient, true, true, accountId);
          void refreshModelAvailability(queryClient);
          successToast(t('startedTitle'), { description: t('startedDescription') });
          router.replace(uiRoutes().session(projectId, result.sessionId));
        })
        .catch(() => errorToast(t('onboardingFailed'), { duration: Infinity, actions: retry }));
    finish();
  }, [params?.id, searchParams, queryClient, router, t, tFirstChat]);

  return null;
}
