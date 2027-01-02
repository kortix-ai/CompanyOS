// KRTX-6078: the onboarding chat ends on the trial card, and a person without a
// card had no way past it. Driven through the mounted host; the SDK, the router
// and the account state are the boundary, the stores and the chat are real.
import { afterEach, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';

import messages from '../../../../translations/en.json';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900, url: 'https://kortix.test/workspaces/w1' });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  location: win.location,
  getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && (!(key in globalThis) || key.endsWith('Event'))) {
    Object.assign(globalThis, { [key]: Reflect.get(win, key) });
  }
}

let stampFails = false;
const stamped: string[] = [];
const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  setWorkspaceOnboardingProfile: async () => ({}),
  startSignupTrial: async () => ({ status: 'checkout_created', checkout_url: '#stripe' }),
  // No card form: the button that opens Stripe's page stands in for it.
  startEmbeddedSignupTrial: async () => Promise.reject(new Error('No Stripe here')),
  setWorkspaceOnboardingComplete: async (projectId: string) => {
    if (stampFails) throw new Error('Network error');
    stamped.push(projectId);
    return { project_id: projectId, metadata: { onboarding_completed_at: 'now' }, onboarding_completed_now: true };
  },
}));
const sdkReact = await import('@kortix/sdk/react');
const billing = await import('@kortix/ui/internal/billing/index');
mock.module('@kortix/ui/internal/billing/index', () => ({
  ...billing,
  useAccountState: () => ({ data: { signup_trial: { days: 7, credits: 500, monthly_usd: 50 } } }),
}));
const motion = await import('@kortix/ui/internal/hooks/use-reduced-motion');
mock.module('@kortix/ui/internal/hooks/use-reduced-motion', () => ({ ...motion, useReducedMotion: () => true }));
mock.module('@/features/providers/auth-provider', () => ({ useAuth: () => ({ user: { id: 'user-1' }, signOut: async () => undefined }) }));
const tracked: Array<[string, Record<string, unknown>]> = [];
mock.module('@/lib/track', () => ({ track: (event: string, properties: Record<string, unknown>) => void tracked.push([event, properties]) }));
const payment = await import('./trial-payment');
mock.module('./trial-payment', () => ({ ...payment, loadTrialStripe: async () => undefined }));
mock.module('next/navigation', () => ({
  usePathname: () => '/workspaces/w1',
  useParams: () => ({ id: 'w1' }),
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ replace: () => undefined }),
}));
const { SignupChat } = await import('./signup-chat');
mock.module('next/dynamic', () => ({ default: () => SignupChat }));

// After the window exists: react-dom decides at load whether the DOM fires events.
const { createRoot } = await import('react-dom/client');
const { SignupChatHost } = await import('./signup-chat-host');
const { useSignupChatStore } = await import('./signup-chat-store');
const { useComposerPrefillStore } = await import('@kortix/ui/internal/stores/composer-prefill-store');
const { firstChatHref, useFirstChatStore } = await import('@kortix/ui/internal/stores/first-chat-store');

const client = new QueryClient();
let root: Root | undefined;
afterEach(async () => act(async () => root?.unmount()));

const button = (name: string) => [...document.querySelectorAll('button')].find((element) => element.textContent === name);

test('the trial card can be skipped: the workspace opens on its first chat with the job in the message box, unsent', async () => {
  const chat = useSignupChatStore.getState();
  chat.start('user-1', 'contoso.example');
  chat.setWorkspace('w1', 'acc-1');
  chat.setSuggestion({ company: null, jobs: [] });
  chat.answer('work', { useCase: 'sales', label: 'Sales' });
  chat.answer('job', { text: 'Research rivals', suggested: true });
  chat.setDraft({ state: 'done', text: '# Rivals\n1. Who\n2. Why\n\n## Who\nTwo.' });
  chat.goToCard();
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const draw = () =>
    act(async () =>
      root?.render(
        <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
          <QueryClientProvider client={client}>
            <SignupChatHost />
          </QueryClientProvider>
        </NextIntlClientProvider>,
      ),
    );
  await draw();
  expect(button('Start free trial')).toBeDefined();

  // Back from Stripe's page, the browser can show this page as it was left.
  await act(async () => button('Start free trial')?.click());
  expect(button('Skip for now')?.disabled).toBe(true);
  await act(async () => void window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })));
  expect(button('Skip for now')?.disabled).toBe(false);

  // A refused stamp keeps the person on the card, with the reason.
  stampFails = true;
  await act(async () => button('Skip for now')?.click());
  expect(document.querySelector('[role=alert]')?.textContent).toBe('Setup could not be finished. Network error');
  expect(useSignupChatStore.getState().projectId).toBe('w1');
  expect(useFirstChatStore.getState().projectIds).toEqual([]);

  stampFails = false;
  await act(async () => button('Skip for now')?.click());
  expect(stamped).toEqual(['w1']);
  expect(window.location.pathname + window.location.search).toBe(firstChatHref('w1'));
  // It stands until that address is in: the usual home never shows between.
  expect(document.querySelector('[data-testid=signup-chat]')).not.toBeNull();
  await draw();
  expect(document.querySelector('[data-testid=signup-chat]')).toBeNull();
  expect(client.getQueryData<unknown>(sdkReact.qk.project.summary('w1'))).toMatchObject({ metadata: { onboarding_completed_at: 'now' } });
  expect(useFirstChatStore.getState().projectIds).toEqual(['w1']);
  const queued = useComposerPrefillStore.getState().prefillByProject.w1;
  expect(queued?.text).toStartWith('Do this job: Research rivals');
  // Part one goes in the text: a workspace with no credits takes no upload, and a file is gone after a reload.
  expect(queued?.text).toEndWith('\n\n# Rivals\n1. Who\n2. Why\n\n## Who\nTwo.');
  expect(queued?.files).toBeUndefined();
  expect(queued?.text).not.toContain('attached');
  // Nothing sends by itself: there are no credits to run it.
  expect(queued?.submit).toBeUndefined();
  expect(tracked.filter(([, properties]) => properties.step === 'pay').map(([, { action }]) => action)).toEqual(['card_failed', 'shown', 'skipped']);
});
