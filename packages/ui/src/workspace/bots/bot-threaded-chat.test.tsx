import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Bot, BotChat, BotChatDrafts, BotMessage } from '@kortix/sdk';

// Synthetic values only.
const win = new Window({ url: 'http://localhost/workspaces/p1/agent/ledger' });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node,
  Event: win.Event, CustomEvent: win.CustomEvent, localStorage: win.localStorage, CSS: win.CSS,
  getComputedStyle: win.getComputedStyle.bind(win), requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, IntersectionObserver: win.IntersectionObserver,
});

// happy-dom's animations reject when stopped: motion then sets styles itself.
(win.Element.prototype as unknown as { animate?: unknown }).animate = undefined;

const { default: messages } = await import('../../../../../apps/web/translations/en.json');
const BOT = {
  bot_id: 'ledger', project_id: 'p1', name: 'Ledger', description: 'Keeps the books tidy.', instructions: '', status: 'idle',
  access: { use: true, configure: true, share: true },
} as unknown as Bot;
const CHAT: BotChat = { bot_id: 'ledger', session_id: '', generation: 1, previous_session_ids: [], workers: [], waiting_thread_root_ids: [], member_count: 1 };

let v2 = true;
let stored: BotMessage[] = [];
let activity = '';
let live: BotChatDrafts = { drafts: [], adopted: new Map() };
let read: readonly string[] = [];
const send = mock((draft: { message_id: string; text: string }): Promise<BotMessage> => new Promise(() => void draft));
const refetch = mock(async () => {});
const sdk = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdk,
  useFeatureFlag: (_id: string, key: string) => ({ enabled: key === 'kortix_v2_ux' ? v2 : key !== 'drives', isLoading: false }),
  useBotMessages: () => ({ messages: stored, hasOlder: false, loadOlder: async () => {}, isLoadingOlder: false, isLoading: false, isError: false, error: null, refetch }),
  useBotRuns: () => ({ data: [], refetch }),
  useBotChatDrafts: (_p: string, sessions: readonly string[]) => ((read = sessions), live),
  useSendBotMessage: () => ({ mutateAsync: send }),
  useMarkBotRead: () => ({ mutate: () => {} }),
  useBotThreadLiveReply: (_p: string, session: string | null, options: { enabled: boolean }) => (session && options.enabled ? { activity } : null),
}));
// The page parts around the conversation: not under test here.
const nothing = () => null;
mock.module('../../session/composer/session-chat-input', () => ({ SessionChatInput: nothing }));
mock.module('./bot-model-switcher', () => ({ BotModelSwitcher: nothing }));
mock.module('./review-settings', () => ({ ReviewSettings: nothing }));
mock.module('./bot-ask-cards', () => ({ BotAskCards: nothing, askKindOf: () => 'answer', useBotAskPlan: () => ({ sessions: [], access: [] }) }));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { BotThreadedChat } = await import('./bot-threaded-chat');

let root: Root;
const draw = async (props: { chat?: BotChat; bot?: Bot; confirmed?: boolean } = {}) =>
  act(async () =>
    root.render(
      createElement(IntlTestProvider, { messages } as never,
        createElement(TestUiHost, { params: { id: 'p1' }, viewerId: 'user-1' } as never,
          createElement(QueryClientProvider, { client } as never,
            createElement(TooltipProvider, null,
              createElement(BotThreadedChat, {
                projectId: 'p1', bot: props.bot ?? BOT, chat: props.chat ?? CHAT, confirmed: props.confirmed ?? true, refetchChat: refetch,
                linkedThreadId: null, onThreadShown: () => {}, layout: (main) => main,
              }))))),
    ),
  );
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const cards = () => [...document.querySelectorAll<HTMLButtonElement>('[data-starter]')];
const dots = () => document.querySelectorAll('[data-testid="typing-indicator"]').length;
const text = () => document.body.textContent ?? '';
const message = (over: Partial<BotMessage>): BotMessage => ({
  message_id: 'm', chat_id: 'c', seq: 1, author: 'person', user_id: 'user-1', session_id: null, run_id: null, task_id: null, thread_root_id: null,
  text: '', files: [], source: 'person', created_at: new Date().toISOString(), ...over,
});

beforeEach(() => {
  v2 = true;
  stored = [];
  activity = '';
  live = { drafts: [], adopted: new Map() };
  localStorage.clear();
  send.mockClear();
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe('a new chat', () => {
  test('the introduction is sent message by message, any input shows the rest, and a later visit shows it at once', async () => {
    await draw();
    const sent = () => document.querySelectorAll('[data-testid="agent-introduction"] [data-sent="true"]').length;
    expect(sent()).toBe(0);
    expect(dots()).toBe(1);
    expect(cards()[0]!.closest('[inert]')).not.toBeNull();
    await act(async () => void window.dispatchEvent(new Event('keydown')));
    expect(sent()).toBe(3);
    expect(dots()).toBe(0);
    expect(cards()[0]!.closest('[inert]')).toBeNull();
    expect(text()).toContain('Keeps the books tidy.');
    await act(async () => root.render(null));
    await draw();
    expect(sent()).toBe(3);
  });

  test('an agent with no description says what it can do', async () => {
    await draw({ bot: { ...BOT, description: '' } });
    expect(text()).toContain('I can set and track goals, write documents, build small apps, and check things on a schedule.');
  });

  test('a card sends its message once, as the person, and leaves with the empty chat; the dots show at once', async () => {
    await draw();
    expect(cards().map((card) => card.dataset.starter)).toEqual(['goal', 'document', 'check']);
    const goal = cards()[0]!;
    await act(async () => {
      goal.click();
      goal.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ text: messages.botPage.chat.starters.goal.message, continue_thread: true });
    expect(cards()).toHaveLength(0);
    expect(text()).toContain(messages.botPage.chat.starters.goal.message);
    expect(dots()).toBe(1);
  });

  test('no card before the chat is confirmed can send, and a viewer who may not post sees none', async () => {
    await draw({ confirmed: false });
    expect(cards().every((card) => card.disabled)).toBe(true);
    await draw({ bot: { ...BOT, access: { ...BOT.access, use: false } } });
    expect(cards()).toHaveLength(0);
  });

  test('a chat with a message has no cards, and with the flag off the hello is the plain one', async () => {
    stored = [message({ text: 'Hello there' })];
    await draw();
    expect(cards()).toHaveLength(0);
    stored = [];
    v2 = false;
    await draw();
    expect(cards()).toHaveLength(0);
    expect(document.querySelector('[data-testid="agent-introduction"]')).toBeNull();
    expect(text()).toContain("Hi, I'm Ledger.");
  });
});

describe('the working state', () => {
  const ask = message({ message_id: 'a', text: 'Close the month' });
  const working: BotChat = { ...CHAT, workers: [{ run_id: 'r', session_id: 's', thread_root_id: 'a', status: 'running', created_at: ask.created_at }] };

  test('beside the orb stands the real step, and Thinking when the log names none', async () => {
    stored = [ask];
    activity = 'Reading files...';
    await draw({ chat: working });
    expect(dots()).toBe(1);
    expect(document.querySelector('[data-testid="working-step"]')?.textContent).toBe('Reading files');
    // The agent's avatar stands right before the orb.
    expect(document.querySelector('[data-testid="typing-indicator"]')?.previousElementSibling?.getAttribute('data-slot')).toBe('agent-mark');
    activity = 'Working on it...';
    await draw({ chat: { ...working } });
    expect(dots()).toBe(1);
    expect(document.querySelector('[data-testid="working-step"]')?.textContent).toBe('Thinking');
  });

  test('a worker that stops before its answer is read keeps the dots, and the answer takes their place', async () => {
    // Older than the wait a message alone gets: only the worker holds the dots.
    stored = [{ ...ask, created_at: new Date(Date.now() - 600_000).toISOString() }];
    await draw({ chat: working });
    const done: BotChat = { ...CHAT, workers: [{ ...working.workers![0]!, status: 'done' }] };
    await draw({ chat: done });
    expect(dots()).toBe(1);
    stored = [...stored, message({ message_id: 'b', seq: 2, author: 'agent', user_id: null, session_id: 's', thread_root_id: 'a', source: 'cli', text: 'The month is closed.' })];
    await draw({ chat: done });
    expect(dots()).toBe(0);
    expect(document.querySelectorAll('[data-item-key="dm:b"]')).toHaveLength(1);
  });

  test('the answer grows in the place of the dots, and its stored message keeps the bubble', async () => {
    stored = [ask];
    await draw({ chat: working });
    expect(read).toEqual(['s']);
    const draft = { draftId: 'd', sessionId: 's', state: 'writing' as const, text: 'The month', startedAt: new Date().toISOString(), before: [] };
    live = { ...live, drafts: [draft] };
    await draw({ chat: { ...working } });
    expect(dots()).toBe(0);
    const bubble = document.querySelector('[data-item-key="live:d"]');
    expect(bubble).not.toBeNull();
    live = { ...live, drafts: [{ ...draft, text: 'The month is closed.' }] };
    await draw({ chat: { ...working } });
    expect(document.querySelector('[data-item-key="live:d"]')).toBe(bubble);
    // Nothing to copy or answer until it is a message.
    expect(bubble!.querySelectorAll('button')).toHaveLength(0);

    live = { drafts: [], adopted: new Map([['b', 'd']]) };
    stored = [ask, message({ message_id: 'b', seq: 2, author: 'agent', user_id: null, session_id: 's', thread_root_id: 'a', source: 'cli', text: 'The month is closed.' })];
    await draw({ chat: { ...working } });
    expect(document.querySelector('[data-item-key="dm:b"]')).toBe(bubble);
    // The rest is written out, not dropped in: until then there is still nothing to copy.
    expect(bubble!.querySelectorAll('button')).toHaveLength(0);
    for (let step = 0; step < 20 && bubble!.querySelectorAll('button').length === 0; step += 1) await act(async () => new Promise((done) => setTimeout(done, 10)));
    expect(bubble!.textContent).toContain('The month is closed.');
    expect(bubble!.querySelectorAll('button').length).toBeGreaterThan(0);
  });
});
