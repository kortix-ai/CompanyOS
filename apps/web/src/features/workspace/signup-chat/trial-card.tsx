'use client';

import { startEmbeddedSignupTrial } from '@kortix/sdk';
import { Button } from '@kortix/ui/button';
import Loading from '@kortix/ui/loading';
import { Skeleton } from '@kortix/ui/skeleton';
import { errorToast } from '@kortix/ui/toast';
import { SkipButton } from '@kortix/ui/workspace/home/onboarding-frame';
import { useTheme } from 'next-themes';
import { useEffect, useRef, useState } from 'react';

import { openSignupTrialCheckout, trialReturnUrls } from '@/features/billing/signup-trial';
import { type SignupTrialTerms, useSignupTrialCopyValues } from '@/features/billing/signup-trial-offer';
import { useFormatter, useLocale, useTranslations } from '@/i18n/use-translations';
import { cn } from '@kortix/ui';

import { openTrialCheckout, trialAppearance, trialCardFailure, type TrialCardFailure, type TrialCheckout } from './trial-payment';

/** The day the trial ends and the first payment is due. */
export function useTrialEnd(days: number): string {
  const format = useFormatter();
  const [end] = useState(() => new Date(Date.now() + days * 86_400_000));
  return format.dateTime(end, { month: 'short', day: 'numeric' });
}

/**
 * The trial's terms and its card form, in the chat. Stripe holds the card.
 * When the form cannot show (Stripe.js blocked, an older API), the button
 * opens Stripe's own page instead. When Stripe could not verify the person (a
 * failed captcha or 3-D Secure), that page is offered under the message.
 * "Skip for now" is the way past the card, whatever the form does.
 * `onUnavailable`: the API has no trial for this workspace.
 */
export function TrialCard({
  terms,
  projectId,
  accountId,
  onShown,
  onStarted,
  onUnavailable,
  onFailed,
  onHosted,
  onSkip,
}: {
  terms: SignupTrialTerms;
  projectId: string;
  accountId: string;
  /** The form, or the button that replaces it, is up. */
  onShown: () => void;
  onStarted: () => void;
  onUnavailable: () => void;
  onFailed: (failure: TrialCardFailure) => void;
  /** They chose Stripe's page after a failed attempt. */
  onHosted: () => void;
  /** Opens the workspace without the trial; rejects when it cannot. */
  onSkip: () => Promise<void>;
}) {
  const t = useTranslations('signupChat.trial');
  const tTrial = useTranslations('signupTrial');
  const tSetup = useTranslations('workspaceOnboarding');
  const values = useSignupTrialCopyValues(terms);
  const end = useTrialEnd(terms.days);
  const locale = useLocale();
  const { resolvedTheme } = useTheme();
  const cardRef = useRef<HTMLDivElement>(null);
  const walletRef = useRef<HTMLDivElement>(null);
  const [checkout, setCheckout] = useState<TrialCheckout | null>(null);
  const [form, setForm] = useState<'loading' | 'ready' | 'hosted'>('loading');
  const [wallets, setWallets] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<'card' | 'hosted' | 'skip' | null>(null);
  // Stripe's own page is worth a try: the card was not refused.
  const [offerHosted, setOfferHosted] = useState(false);
  const complete = useRef(false);
  const busy = useRef(false);

  const handlers = useRef({ onShown, onStarted, onUnavailable, onFailed });
  handlers.current = { onShown, onStarted, onUnavailable, onFailed };

  const confirm = async (session: TrialCheckout, wallet?: unknown) => {
    if (busy.current) return;
    busy.current = true;
    setPending('card');
    setError(null);
    setOfferHosted(false);
    const result = await session
      .confirm({ redirect: 'if_required', ...(wallet ? { expressCheckoutConfirmEvent: wallet } : {}) })
      .catch(() => null);
    if (result?.type === 'success') {
      handlers.current.onStarted();
      return;
    }
    busy.current = false;
    setPending(null);
    const failure: TrialCardFailure = result ? trialCardFailure(result.error, Boolean(wallet) || complete.current) : { reason: 'error' };
    const hosted = failure.reason === 'unconfirmed' || failure.reason === 'error';
    setOfferHosted(hosted);
    setError(hosted ? t('unconfirmed') : (result?.error.message ?? t('declined')));
    handlers.current.onFailed(failure);
  };
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;

  useEffect(() => {
    let live = true;
    complete.current = false;
    let elements: Array<{ destroy: () => void }> = [];
    const fail = () => {
      if (!live) return;
      setForm('hosted');
      handlers.current.onFailed({ reason: 'load' });
    };
    void (async () => {
      try {
        const { successUrl: returnUrl } = trialReturnUrls(projectId, accountId);
        const started = await startEmbeddedSignupTrial({ accountId, returnUrl, locale });
        if (!live) return;
        if (started.status !== 'checkout_created') return handlers.current.onUnavailable();
        const session = await openTrialCheckout(started.client_secret);
        if (!live || !cardRef.current || !walletRef.current) return;
        const payment = session.createPaymentElement({ layout: 'tabs', wallets: { applePay: 'never', googlePay: 'never' } });
        const express = session.createExpressCheckoutElement({ buttonHeight: 40, paymentMethods: { link: 'never', amazonPay: 'never' } });
        elements = [payment, express];
        payment.on('ready', () => live && setForm('ready'));
        payment.on('change', (event: { complete: boolean }) => {
          complete.current = event.complete;
        });
        payment.on('loaderror', () => live && fail());
        express.on('ready', (event: { availablePaymentMethods?: object }) => live && setWallets(Boolean(event.availablePaymentMethods)));
        express.on('confirm', (event: unknown) => void confirmRef.current(session, event));
        payment.mount(cardRef.current);
        express.mount(walletRef.current);
        setCheckout(session);
      } catch {
        fail();
      }
    })();
    return () => {
      live = false;
      for (const element of elements) element.destroy();
    };
  }, [accountId, projectId, locale]);

  useEffect(() => {
    if (form !== 'loading') handlers.current.onShown();
  }, [form]);

  useEffect(() => {
    checkout?.changeAppearance(trialAppearance());
  }, [checkout, resolvedTheme]);

  // The browser's Back from Stripe's page can restore this page as it was left: busy, with nothing running.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setPending(null);
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  const openHosted = async () => {
    setPending('hosted');
    const opened = await openSignupTrialCheckout(projectId, accountId).catch(() => false);
    if (opened) return;
    setPending(null);
    errorToast(tTrial('offerFailed'));
  };

  const skip = async () => {
    setPending('skip');
    setError(null);
    await onSkip().catch((cause: unknown) => {
      setPending(null);
      setError(tSetup('finish.failed', { reason: cause instanceof Error ? cause.message : String(cause) }));
    });
  };
  // The main button's own work, not the offer's under it or the skip.
  const starting = pending === 'card' || (pending === 'hosted' && !offerHosted);

  return (
    <section className="animate-in fade-in-0 rounded-2xl border p-5" aria-labelledby="signup-chat-trial" data-testid="signup-chat-trial" data-form={form}>
      <h2 id="signup-chat-trial" className="text-lg font-medium tracking-tight">
        {tTrial('offerTitle', values)}
      </h2>
      <ol className="mt-4 flex flex-col text-sm">
        {[
          { when: t('today'), what: t('todayTerms', values), last: false },
          { when: end, what: t('laterTerms', values), last: true },
        ].map(({ when, what, last }) => (
          <li key={when} className="grid grid-cols-[0.75rem_4.5rem_1fr] gap-x-3">
            <span className="flex flex-col items-center" aria-hidden>
              <span className={cn('border-foreground mt-1.5 size-2.5 shrink-0 rounded-full border', !last && 'bg-foreground')} />
              {last ? null : <span className="bg-border -mb-1.5 w-px flex-1" />}
            </span>
            <span className="font-medium">{when}</span>
            <span className={cn('text-muted-foreground', !last && 'pb-3')}>{what}</span>
          </li>
        ))}
      </ol>

      {form === 'hosted' ? null : (
        <div className="mt-5 flex flex-col">
          <div ref={walletRef} className={cn(wallets ? 'mb-4' : 'h-0 overflow-hidden')} />
          {wallets ? (
            <div className="text-muted-foreground mb-4 flex items-center gap-3 text-xs">
              <span className="bg-border h-px flex-1" />
              {t('orCard')}
              <span className="bg-border h-px flex-1" />
            </div>
          ) : null}
          <div className="relative min-h-36">
            <div ref={cardRef} />
            {form === 'loading' ? (
              <div className="absolute inset-0 flex flex-col gap-3" role="status" aria-label={t('loading')}>
                <Skeleton className="h-14 w-full" />
                <div className="grid grid-cols-2 gap-3">
                  <Skeleton className="h-14" />
                  <Skeleton className="h-14" />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {error ? (
        <p role="alert" className="text-destructive mt-3 text-sm">
          {error}
        </p>
      ) : null}
      <Button
        type="button"
        size="lg"
        className="mt-4 w-full"
        disabled={pending !== null || form === 'loading'}
        aria-busy={starting}
        onClick={() => (form === 'hosted' ? void openHosted() : checkout ? void confirm(checkout) : undefined)}
      >
        {starting ? <Loading className="size-4 shrink-0" /> : null}
        {pending === 'card' ? t('starting') : tTrial('startAction')}
      </Button>
      {offerHosted ? (
        <Button
          type="button"
          variant="outline"
          size="lg"
          className="mt-2 w-full"
          disabled={pending !== null}
          aria-busy={pending === 'hosted'}
          onClick={() => {
            onHosted();
            void openHosted();
          }}
        >
          {pending === 'hosted' ? <Loading className="size-4 shrink-0" /> : null}
          {t('openHosted')}
        </Button>
      ) : null}
      <p className="text-muted-foreground mt-3 text-center text-xs text-balance">{t('note', { date: end })}</p>
      <div className="mt-3 flex justify-center">
        <SkipButton disabled={pending !== null} onClick={() => void skip()} />
      </div>
    </section>
  );
}
