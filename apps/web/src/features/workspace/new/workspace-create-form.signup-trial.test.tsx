import { afterAll, expect, mock, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UiProvider, defaultUiNavigation } from '@kortix/ui/providers/ui-provider';
import { createElement, forwardRef, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * A new person answers two questions first (`SignupQuestions`); nothing is
 * created until both are answered or skipped, and no reload asks twice.
 *
 * KRTX-5516: a person's first workspace starts on the signup trial with no
 * repository: `POST /v1/workspaces/trial`, then its Checkout; the repository
 * comes after the card. Without that trial the usual create runs, and its
 * Checkout opens as soon as the create is accepted (KRTX-5522). The real form, create hook, trial helper and SDK
 * transport run; only `fetch` answers, with synthetic values. The create's
 * stream stops after its `creating_repository` phase until the test lets it
 * end, as a slow repository create would.
 */

const requests: { method: string; path: string; body: string }[] = [];
/** What `POST /v1/workspaces/trial` answers: the trial workspace, no trial, or a 502 (Stripe down). */
let trialWorkspace: boolean | 'error' = true;
/** `POST /v1/billing/trial` has no trial either: the trial is switched off. */
let noTrial = false;
let finishCreate = () => {};
const createEnded = new Promise<void>((resolve) => (finishCreate = resolve));

function createStream(): Response {
  const encoder = new TextEncoder();
  const frame = (data: unknown) => encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(frame({ type: 'phase', phase: 'validating' }));
        controller.enqueue(frame({ type: 'phase', phase: 'creating_repository', account_id: 'acct-new', project_id: 'proj-new' }));
        await createEnded;
        controller.enqueue(frame({ type: 'done', project: { project_id: 'proj-new', account_id: 'acct-new' } }));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

configureKortix({
  backendUrl: 'https://create-form.example.test/v1',
  getToken: async () => 'synthetic-token',
  fetch: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, body: String(init?.body ?? '') });
    if (url.pathname === '/v1/workspaces/git/backend') return Response.json({ configured: true, operator: false });
    if (url.pathname === '/v1/workspaces/trial' && method === 'POST') {
      if (trialWorkspace === 'error') return Response.json({ error: 'Stripe unavailable' }, { status: 502 });
      return Response.json(
        trialWorkspace
          ? { status: 'checkout_created', checkout_url: 'https://checkout.example.test/first', workspace_id: 'ws-new', account_id: 'acct-new' }
          : { status: 'unavailable' },
      );
    }
    if (url.pathname === '/v1/workspaces' && method === 'POST') return createStream();
    if (url.pathname === '/v1/billing/trial') {
      if (noTrial) return Response.json({ status: 'unavailable' });
      return Response.json({ status: 'checkout_created', checkout_url: 'https://checkout.example.test/trial' });
    }
    if (url.pathname === '/v1/workspaces/proj-new/onboarding') {
      return Response.json({ project_id: 'proj-new', account_id: 'acct-new', metadata: { onboarding: { use_case: 'sales' } } });
    }
    return Response.json({ error: 'Workspace not found' }, { status: 404 });
  },
});

const assigned: string[] = [];
const replaced: string[] = [];
const previousWindow = (globalThis as { window?: unknown }).window;
const ANSWERED = { heard_from: 'youtube', use_case: 'sales' };
const storage = new Map<string, string>([['kortix:signup-answers', JSON.stringify(ANSWERED)]]);
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
};
Object.assign(globalThis, {
  window: { location: { origin: 'https://app.example.test', assign: (url: string) => void assigned.push(url) }, localStorage },
});
afterAll(() => Object.assign(globalThis, { window: previousWindow }));

const router = { push: () => {}, replace: (url: string) => void replaced.push(url), back: () => {}, prefetch: () => {} };
mock.module('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => '/workspaces',
}));
const tracked: unknown[] = [];
const realTrack = await import('@/lib/track');
mock.module('@/lib/track', () => ({ ...realTrack, track: (event: string, properties: unknown) => void tracked.push([event, properties]) }));
const realConfig = await import('@/lib/config');
mock.module('@/lib/config', () => ({ ...realConfig, isBillingEnabled: () => true, isAccountCreationRestricted: () => false }));
/** The signed-in person's Supabase profile fields; a test sets a name to see the default workspace name. */
let userMetadata: Record<string, unknown> = {};
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'pr-demo@example.test', user_metadata: userMetadata }, isLoading: false }),
}));
mock.module('@kortix/ui/workspace/sidebar/use-workspace-directory', () => ({
  useWorkspaceDirectory: () => ({
    accounts: [],
    workspaces: [],
    loading: false,
    failedAccountIds: [],
    reusableAccount: null,
    githubSourceAccount: null,
    retryFailed: () => {},
  }),
}));
mock.module('@kortix/ui/internal/hooks/admin/use-admin-role', () => ({ useAdminRole: () => ({ data: null }) }));

// motion/react with no DOM: the same tag, animation-only props stripped.
const MOTION_ONLY_PROPS = new Set(['initial', 'animate', 'exit', 'transition', 'variants', 'layout']);
const motionComponents = new Proxy(
  {},
  {
    get: (_target, tag: string) =>
      forwardRef(function MotionStub(motionProps: Record<string, unknown>, ref) {
        const domProps = Object.fromEntries(Object.entries(motionProps).filter(([key]) => !MOTION_ONLY_PROPS.has(key)));
        return createElement(tag, { ...domProps, ref });
      }),
  },
);
const realMotion = await import('motion/react');
mock.module('motion/react', () => ({
  ...realMotion,
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  m: motionComponents,
  useReducedMotion: () => true,
}));

const { WorkspaceCreateForm } = await import('./workspace-create-form');

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountFirst(): Promise<ReactTestRenderer | undefined> {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderer = create(
      <QueryClientProvider client={client}>
        <UiProvider useViewerId={() => 'user-1'} navigation={{ ...defaultUiNavigation, useRouter: () => router }}>
          <WorkspaceCreateForm firstWorkspace />
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return renderer;
}

const button = (renderer: ReactTestRenderer, name: string) =>
  renderer.root.find((node) => node.type === 'button' && node.findAll((part) => part.children.join('') === name).length > 0);
const press = async (renderer: ReactTestRenderer, name: string) => {
  await act(async () => button(renderer, name).props.onClick());
  await settle();
};
const heading = (renderer: ReactTestRenderer) => renderer.root.findByType('h1').children.join('');
const posts = () => requests.filter((request) => request.method === 'POST').map((request) => request.path);

test('a new person answers both questions before anything is created, and a reload resumes', async () => {
  storage.clear();
  trialWorkspace = true;
  let renderer = (await mountFirst())!;
  expect(heading(renderer)).toBe('How did you hear about Kortix?');
  await press(renderer, 'YouTube');
  expect(heading(renderer)).toBe('What will you use Kortix for?');
  expect(posts()).toEqual([]);

  await act(async () => renderer.unmount());
  renderer = (await mountFirst())!;
  expect(heading(renderer)).toBe('What will you use Kortix for?');
  expect(posts()).toEqual([]);

  await press(renderer, 'Sales');
  expect(posts()).toEqual(['/v1/workspaces/trial']);
  expect(assigned).toEqual(['https://checkout.example.test/first']);
  expect(tracked).toEqual([
    ['signup_question_answered', { question: 'heard_from', answer: 'youtube' }],
    ['signup_question_answered', { question: 'use_case', answer: 'sales' }],
  ]);
  expect(JSON.parse(storage.get('kortix:signup-answers')!)).toEqual(ANSWERED);

  await act(async () => renderer.unmount());
  requests.length = assigned.length = tracked.length = 0;
});

test('Skip for now passes both questions, and is counted', async () => {
  storage.clear();
  const renderer = (await mountFirst())!;
  await press(renderer, 'Skip for now');
  expect(heading(renderer)).toBe('What will you use Kortix for?');
  await press(renderer, 'Skip for now');
  expect(posts()).toEqual(['/v1/workspaces/trial']);
  expect(tracked).toEqual([
    ['signup_question_answered', { question: 'heard_from', answer: 'skipped' }],
    ['signup_question_answered', { question: 'use_case', answer: 'skipped' }],
  ]);
  await act(async () => renderer.unmount());
  requests.length = assigned.length = tracked.length = 0;
  storage.set('kortix:signup-answers', JSON.stringify(ANSWERED));
});

test('the first workspace goes to the trial Checkout with no create and no repository', async () => {
  trialWorkspace = true;
  const renderer = await mountFirst();
  const writes = requests.filter((request) => request.method !== 'GET').map((request) => `${request.method} ${request.path}`);
  expect(writes).toEqual(['POST /v1/workspaces/trial']);
  const body = JSON.parse(requests.find((request) => request.path === '/v1/workspaces/trial')?.body ?? '{}');
  // No profile name: the neutral default, never a part of the email (KRTX-5734).
  expect(body.name).toBe('My workspace');
  expect(body).toMatchObject({
    success_url: 'https://app.example.test/workspaces/{WORKSPACE_ID}?signup_trial={ACCOUNT_ID}',
    cancel_url: 'https://app.example.test/workspaces/{WORKSPACE_ID}?signup_trial_canceled={ACCOUNT_ID}',
  });
  expect(assigned).toEqual(['https://checkout.example.test/first']);
  expect(replaced).toEqual([]);
  await act(async () => renderer?.unmount());
  requests.length = 0;
  assigned.length = 0;
  trialWorkspace = false;
});

test('a failed trial call keeps the form with Try again and creates nothing; Try again opens the Checkout', async () => {
  trialWorkspace = 'error';
  const renderer = await mountFirst();
  expect(requests.filter((request) => request.method === 'POST').map((request) => request.path)).toEqual(['/v1/workspaces/trial']);
  expect(assigned).toEqual([]);
  const alert = renderer!.root.findAll((node) => node.props.role === 'alert')[0];
  expect(alert!.findByType('p').children.join('')).toBe('Could not open the trial checkout. Try again.');
  trialWorkspace = true;
  const tryAgain = alert!.findAll((node) => node.type === 'button')[0]!;
  await act(async () => tryAgain.props.onClick());
  await settle();
  expect(requests.filter((request) => request.method === 'POST').map((request) => request.path)).toEqual([
    '/v1/workspaces/trial',
    '/v1/workspaces/trial',
  ]);
  expect(assigned).toEqual(['https://checkout.example.test/first']);
  await act(async () => renderer?.unmount());
  requests.length = 0;
  assigned.length = 0;
  trialWorkspace = false;
});

test('no trial workspace: the usual create runs and opens the trial Checkout while its repository is still being created', async () => {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderer = create(
      <QueryClientProvider client={client}>
        <UiProvider useViewerId={() => 'user-1'} navigation={{ ...defaultUiNavigation, useRouter: () => router }}>
          <WorkspaceCreateForm firstWorkspace />
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  await settle();

  // The create is still open: no `done` yet.
  const writes = requests.filter((request) => request.method !== 'GET').map((request) => `${request.method} ${request.path}`);
  expect(writes).toContain('POST /v1/workspaces');
  const trial = requests.find((request) => request.path === '/v1/billing/trial');
  expect(JSON.parse(trial?.body ?? '{}')).toMatchObject({
    account_id: 'acct-new',
    success_url: 'https://app.example.test/workspaces/proj-new?signup_trial=acct-new',
    cancel_url: 'https://app.example.test/workspaces/proj-new?signup_trial_canceled=acct-new',
  });
  expect(assigned).toEqual(['https://checkout.example.test/trial']);

  // The create ends while the Checkout loads: it opens nothing else and asks for no second Checkout.
  finishCreate();
  await settle();
  expect(requests.filter((request) => request.path === '/v1/billing/trial')).toHaveLength(1);
  expect(assigned).toHaveLength(1);
  expect(replaced).toEqual([]);
  await act(async () => renderer?.unmount());
});

test('the first workspace is named after its owner (KRTX-5734)', async () => {
  requests.length = 0;
  trialWorkspace = true;
  userMetadata = { full_name: 'Ada Lovelace' };
  const renderer = await mountFirst();
  const trial = requests.find((request) => request.path === '/v1/workspaces/trial');
  expect(JSON.parse(trial?.body ?? '{}').name).toBe('Ada workspace');
  await act(async () => renderer?.unmount());
  requests.length = 0;
  assigned.length = 0;
  userMetadata = {};
  trialWorkspace = false;
});

test('no trial at all: the use case is on the workspace before it opens, so its setup does not ask again', async () => {
  noTrial = true;
  trialWorkspace = false;
  const renderer = await mountFirst();
  const profile = requests.find((request) => request.path === '/v1/workspaces/proj-new/onboarding');
  expect(JSON.parse(profile?.body ?? '{}')).toEqual({ profile: { use_case: 'sales' } });
  expect(assigned).toEqual([]);
  expect(replaced).toEqual(['/workspaces/proj-new']);
  await act(async () => renderer?.unmount());
});
