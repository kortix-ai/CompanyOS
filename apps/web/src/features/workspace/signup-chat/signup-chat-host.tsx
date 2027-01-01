'use client';

import { setWorkspaceOnboardingComplete } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { isFirstChatRequested } from '@kortix/ui/internal/stores/first-chat-store';
import { useQueryClient } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';

import {
  SIGNUP_TRIAL_CANCELED_PARAM,
  SIGNUP_TRIAL_PARAM,
  SIGNUP_TRIAL_RESUME_PARAM,
  trialReturnUrls,
} from '@/features/billing/signup-trial';
import { useAuth } from '@/features/providers/auth-provider';
import { useTranslations } from '@/i18n/use-translations';

import { openFirstChat, signupChatKickoff } from './kickoff';
import { useSignupChatStore } from './signup-chat-store';

const SignupChat = dynamic(() => import('./signup-chat').then((module) => module.SignupChat), { ssr: false });

/**
 * The onboarding chat over the app. It starts on `/workspaces`, while the
 * workspace is created, and stays up when the address becomes the
 * workspace's: one screen, so it is mounted above both. The page under it is
 * inert, not hidden: the create runs there. Stripe's own frames (a bank
 * check, a wallet) mount on the body, outside it. Back from a Checkout
 * `SignupTrialReturnWatcher` has the screen. Mount inside Suspense.
 */
export function SignupChatHost() {
  const { user } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const params = useParams<{ id?: string }>();
  const search = useSearchParams();
  const queryClient = useQueryClient();
  const tKickoff = useTranslations('signupChat.kickoff');
  const tFirstChat = useTranslations('firstChat');
  const active = useSignupChatShown({ userId: user?.id, pathname, routeId: params?.id });
  const returning = [SIGNUP_TRIAL_PARAM, SIGNUP_TRIAL_CANCELED_PARAM, SIGNUP_TRIAL_RESUME_PARAM].some((name) => search.has(name));
  // Skipped: over once the first chat's address is in. Any earlier, the usual home shows between.
  const skipped = active && isFirstChatRequested(search);
  useEffect(() => {
    if (skipped) useSignupChatStore.getState().stop();
  }, [skipped]);
  if (!active || returning) return null;
  // Past the card: the workspace opens without the trial, with the job the chat
  // started in the message box. Nothing sends: there are no credits to run it.
  // They take no upload either, so part one goes in the text, not as a file.
  const skip = async (projectId: string) => {
    const { onboarding_completed_now: _, ...row } = await setWorkspaceOnboardingComplete(projectId, true);
    await queryClient.cancelQueries({ queryKey: qk.project.summary(projectId) });
    queryClient.setQueryData(qk.project.summary(projectId), row);
    const { draft } = useSignupChatStore.getState();
    const text = signupChatKickoff(projectId, tKickoff)?.text ?? tFirstChat('kickoff');
    openFirstChat(projectId, { routeId: params?.id, replace: router.replace, text: draft?.state === 'done' ? `${text}\n\n${draft.text}` : text });
  };
  return (
    <SignupChat
      onSkip={skip}
      onStarted={(projectId, accountId) => {
        const { pathname: path, search: query } = new URL(trialReturnUrls(projectId, accountId).successUrl);
        router.replace(path + query);
      }}
    />
  );
}

/** The chat runs for this person, on the chooser or on their new workspace. False until the browser's state is read. */
function useSignupChatShown({ userId, pathname, routeId }: { userId?: string; pathname: string; routeId?: string }): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const owner = useSignupChatStore((state) => state.userId);
  const projectId = useSignupChatStore((state) => state.projectId);
  if (!mounted || !userId || owner !== userId) return false;
  return routeId ? routeId === projectId : /\/workspaces\/?$/.test(pathname);
}

/** The app's routes: they take no focus and no clicks while the chat is over them. */
export function UnderSignupChat({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const pathname = usePathname();
  const params = useParams<{ id?: string }>();
  const covered = useSignupChatShown({ userId: user?.id, pathname, routeId: params?.id });
  return (
    <div className="contents" inert={covered || undefined}>
      {children}
    </div>
  );
}
