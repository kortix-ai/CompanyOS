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
  openSignupTrialCheckout,
  startOnboardingChat,
  waitForTrialStart,
} from './signup-trial';

/**
 * Back from the signup trial's Checkout, on `/workspaces/<id>` (KRTX-5516).
 *
 * `?signup_trial=<account>`: confetti at once, then, once the server has the
 * trial, straight into the onboarding chat with the kickoff sent (one chat
 * per workspace, `startOnboardingChat`). Nothing waits on the celebration,
 * and `fireConfetti` honours reduced motion.
 * `?signup_trial_canceled=<account>`: the Checkout was left. Nothing started;
 * the toast offers it again. Either param is stripped, so a refresh replays
 * neither. Mount once, app-wide, inside Suspense (it reads search params).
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
    stripParam(started ? SIGNUP_TRIAL_PARAM : SIGNUP_TRIAL_CANCELED_PARAM);

    if (!started) {
      infoToast(t('canceledTitle'), {
        description: t('canceledDescription'),
        duration: Infinity,
        actions: [{ label: t('startAction'), onClick: () => void openSignupTrialCheckout(projectId, accountId) }],
      });
      return;
    }

    fireConfetti();
    void (async () => {
      if (!(await waitForTrialStart(accountId))) {
        infoToast(t('pendingTitle'), { description: t('pendingDescription') });
        return;
      }
      invalidateAccountState(queryClient, true, true, accountId);
      void refreshModelAvailability(queryClient);
      successToast(t('startedTitle'), { description: t('startedDescription') });
      const sessionId = await startOnboardingChat(projectId, tFirstChat('kickoff'));
      router.replace(uiRoutes().session(projectId, sessionId));
    })().catch(() => errorToast(t('onboardingFailed')));
  }, [params?.id, searchParams, queryClient, router, t, tFirstChat]);

  return null;
}
