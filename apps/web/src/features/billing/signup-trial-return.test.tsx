import { beforeEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

/**
 * The signup trial's Checkout return (KRTX-5516), driven through the mounted
 * watcher. Paid: "Setting up your workspace" over the page, then the
 * workspace opens on its home with nothing sent; the marker stays until then,
 * and a trial not there yet or a failed setup shows Try again in place. Left:
 * a workspace that exists opens with an offer toast; a first workspace with no
 * repository keeps the offer on screen. The trial helpers, SDK, toasts and
 * router are the boundary.
 */
type Toast = { title: string; options?: { actions?: Array<{ label: string; onClick: () => void }> } };

let search = new URLSearchParams();
let trialStarts: boolean[] = [];
let ready: Array<string | null> = [];
let rows: Array<{ account_id: string; project_id: string; metadata?: Record<string, unknown> }> = [];
const calls = {
  wait: [] as string[],
  ready: [] as string[],
  checkout: [] as Array<[string, string]>,
  onboarded: [] as string[],
  stripped: [] as string[],
  replaced: [] as string[],
  confetti: 0,
  toasts: [] as Array<Toast & { kind: string }>,
};
const toast = (kind: string) => (title: string, options?: Toast['options']) => void calls.toasts.push({ kind, title, options });

mock.module('next/navigation', () => ({
  useSearchParams: () => search,
  useParams: () => ({ id: 'w1' }),
  useRouter: () => ({ replace: (url: string) => void calls.replaced.push(url) }),
}));
mock.module('@/i18n/use-translations', () => ({ useTranslations: (ns: string) => (key: string) => `${ns}.${key}` }));
let signedOut = 0;
mock.module('@/features/providers/auth-provider', () => ({ useAuth: () => ({ signOut: async () => void (signedOut += 1) }) }));
mock.module('@/lib/confetti', () => ({ fireConfetti: () => void (calls.confetti += 1) }));
mock.module('@kortix/ui/toast', () => ({ infoToast: toast('info'), errorToast: toast('error'), successToast: toast('success') }));
mock.module('@kortix/ui/internal/billing/index', () => ({ invalidateAccountState: () => undefined }));
mock.module('@/features/billing/billing-return', () => ({
  refreshModelAvailability: async () => undefined,
  stripParam: (param: string) => {
    calls.stripped.push(param);
    search.delete(param);
  },
}));
const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  listWorkspaces: async () => rows,
  setWorkspaceOnboardingComplete: async (projectId: string) => void calls.onboarded.push(projectId),
}));
mock.module('./signup-trial', () => ({
  SIGNUP_TRIAL_PARAM: 'signup_trial',
  SIGNUP_TRIAL_CANCELED_PARAM: 'signup_trial_canceled',
  openSignupTrialCheckout: async (projectId: string, accountId: string) => {
    calls.checkout.push([projectId, accountId]);
    return true;
  },
  waitForTrialStart: async (accountId: string) => {
    calls.wait.push(accountId);
    return trialStarts.shift() ?? true;
  },
  readySignupTrialWorkspace: async (accountId: string) => {
    calls.ready.push(accountId);
    return ready.length ? ready.shift()! : 'w1';
  },
}));

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { SignupTrialReturnWatcher } = await import('./signup-trial-return');

async function mount() {
  let view: ReactTestRenderer | undefined;
  const client = new QueryClient();
  client.invalidateQueries = async () => undefined;
  await act(async () => {
    view = create(
      <QueryClientProvider client={client}>
        <SignupTrialReturnWatcher />
      </QueryClientProvider>,
    );
  });
  if (!view) throw new Error('watcher did not mount');
  return view;
}

/** The screen the watcher shows over the page, or null. */
const screenOf = (view: ReactTestRenderer) =>
  view.root.findAll((node) => node.props['data-slot'] === 'signup-trial-return')[0]?.props['data-screen'] ?? null;
const buttonLabeled = (view: ReactTestRenderer, label: string) =>
  view.root.findAll((node) => node.type === 'button' && JSON.stringify(node.props.children).includes(label))[0];

beforeEach(() => {
  search = new URLSearchParams({ signup_trial: 'acc-1' });
  trialStarts = [];
  ready = [];
  rows = [];
  for (const list of [calls.wait, calls.ready, calls.checkout, calls.onboarded, calls.stripped, calls.replaced, calls.toasts]) list.length = 0;
  calls.confetti = 0;
  signedOut = 0;
});

test('paid: confetti, the workspace is set up, the marker goes and the home opens with nothing sent', async () => {
  const view = await mount();
  expect(calls.confetti).toBe(1);
  expect(calls.wait).toEqual(['acc-1']);
  expect(calls.ready).toEqual(['acc-1']);
  expect(calls.stripped).toEqual(['signup_trial']);
  expect(calls.replaced).toEqual([]);
  expect(calls.toasts.map((t) => [t.kind, t.title])).toEqual([['success', 'signupTrial.startedTitle']]);
  expect(screenOf(view)).toBeNull();
});

test('the trial is not on the server yet: Try again in place, marker kept; Try again finishes', async () => {
  trialStarts = [false, true];
  const view = await mount();
  expect(screenOf(view)).toBe('pending');
  expect(calls.ready).toEqual([]);
  expect(calls.stripped).toEqual([]);
  await act(async () => buttonLabeled(view, 'signupTrial.retryAction')!.props.onClick());
  expect(calls.ready).toEqual(['acc-1']);
  expect(calls.stripped).toEqual(['signup_trial']);
  expect(screenOf(view)).toBeNull();
});

test('setup failed: the failed screen with Try again, marker kept; Try again sets it up', async () => {
  ready = [null, 'w1'];
  const view = await mount();
  expect(screenOf(view)).toBe('failed');
  expect(calls.stripped).toEqual([]);
  await act(async () => buttonLabeled(view, 'signupTrial.retryAction')!.props.onClick());
  expect(calls.ready).toEqual(['acc-1', 'acc-1']);
  expect(calls.stripped).toEqual(['signup_trial']);
});

test("an older create holds the account's workspace under another id: that one opens", async () => {
  ready = ['w2'];
  await mount();
  expect(calls.replaced).toEqual(['/workspaces/w2']);
  expect(calls.stripped).toEqual([]);
});

test('left Checkout, first workspace with no repository: the offer stays on screen and starts the Checkout', async () => {
  search = new URLSearchParams({ signup_trial_canceled: 'acc-1' });
  const view = await mount();
  expect(calls.confetti).toBe(0);
  expect(calls.wait).toEqual([]);
  expect(screenOf(view)).toBe('offer');
  await act(async () => buttonLabeled(view, 'signupTrial.startAction')!.props.onClick());
  expect(calls.checkout).toEqual([['w1', 'acc-1']]);
  // No card, no workspace: the one other way off the screen is to sign out.
  await act(async () => buttonLabeled(view, 'text48f0d3d397d4')!.props.onClick());
  expect(signedOut).toBe(1);
});

test('left Checkout, the workspace exists: it opens onboarded, the marker goes, a toast offers the trial', async () => {
  search = new URLSearchParams({ signup_trial_canceled: 'acc-1' });
  rows = [{ account_id: 'acc-1', project_id: 'w1', metadata: {} }];
  const view = await mount();
  expect(calls.onboarded).toEqual(['w1']);
  expect(calls.stripped).toEqual(['signup_trial_canceled']);
  expect(screenOf(view)).toBeNull();
  const offer = calls.toasts.at(-1);
  expect(offer).toMatchObject({ kind: 'info', title: 'signupTrial.canceledTitle' });
  offer?.options?.actions?.[0]?.onClick();
  expect(calls.checkout).toEqual([['w1', 'acc-1']]);
});

test('no marker: nothing happens', async () => {
  search = new URLSearchParams();
  const view = await mount();
  expect(calls.wait).toEqual([]);
  expect(calls.confetti).toBe(0);
  expect(screenOf(view)).toBeNull();
});
