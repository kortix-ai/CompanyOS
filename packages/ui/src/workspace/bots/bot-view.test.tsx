import { describe, expect, mock, test } from 'bun:test';
import type { Bot } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

// Synthetic values only: every id, name and path below is invented.

const PROJECT = 'project-1';
const BOT: Bot = {
  bot_id: 'ledger',
  project_id: PROJECT,
  name: 'Ledger',
  description: '',
  instructions: '',
  agent_name: 'ledger',
  owner_user_id: 'user-1',
  visibility: 'private',
  status: 'idle',
  memory_paths: { bot: '/Agents/ledger', mine: '/Agents/ledger/me' },
  memory_layer_keys: { bot: 'agent:ledger', mine: 'agent:ledger:me' },
  blocked_connectors: [],
  open_inbox_count: 0,
  access: { use: true, configure: true, share: true },
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
  archived_at: null,
};

/** The workspace flags this render answers: Agents (`kortix_v2_ux`) on, Drive per test. The Agent read, per test. */
let drives = false;
let bot: Bot = BOT;
const real = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...real,
  useFeatureFlag: (_projectId: string | null | undefined, key: string) => ({ enabled: key === 'kortix_v2_ux' || (key === 'drives' && drives), isLoading: false }),
  useDriveAvailability: () => ({ enabled: drives, isLoading: false }),
  useBot: () => ({ data: bot, isLoading: false, isError: false, error: null, isPlaceholderData: false, refetch: () => {} }),
  // The chat is still opening: the page draws its frame (header, panel) around the chat's skeleton.
  useBotChat: () => ({ data: undefined, isError: false, isFetching: true, error: null, isFetchedAfterMount: false, refetch: () => {} }),
}));

/** The chat's computer (its session panel), per test: null until the chat mounts a session. */
let computer: Record<string, () => void> | null = null;
const realPanel = await import('../../session/panel/session-panel-provider');
mock.module('../../session/panel/session-panel-provider', () => ({
  ...realPanel,
  useOptionalSessionPanel: () => computer,
}));
const noop = () => {};
const COMPUTER = { openBrowser: noop, openFiles: noop, openTerminal: noop };

const { BotView } = await import('./bot-view');
const { BotPanel } = await import('./bot-panel');
const { TooltipProvider } = await import('../../primitives/tooltip');

function render(node: ReactNode, search = ''): string {
  return renderToStaticMarkup(
    <IntlTestProvider>
      <TestUiHost params={{ id: PROJECT }} pathname={`/workspaces/${PROJECT}/agent/ledger`} searchParams={search}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <TooltipProvider>{node}</TooltipProvider>
        </QueryClientProvider>
      </TestUiHost>
    </IntlTestProvider>,
  );
}

/** The accessible names of the page's buttons, in order. */
function buttonLabels(html: string): string[] {
  return [...html.matchAll(/<button\b[^>]*>/g)].map((tag) => tag[0].match(/aria-label="([^"]*)"/)?.[1] ?? '');
}

describe('the Agent chat has no Tasks surface', () => {
  test('the header has no Tasks button, also with an old ?pane=tasks link', () => {
    for (const search of ['', 'pane=tasks&task=task-1', 'pane=tasks&view=scheduled']) {
      const html = render(<BotView projectId={PROJECT} botId="ledger" />, search);
      expect(buttonLabels(html)).toContain('Settings');
      expect(buttonLabels(html)).not.toContain('Tasks');
      expect(html).not.toContain('data-bot-panel');
    }
  });

  test('without a folder of its own or a computer the Agent has no details panel button', () => {
    drives = true;
    try {
      expect(buttonLabels(render(<BotView projectId={PROJECT} botId="ledger" />))).not.toContain('Details');
    } finally {
      drives = false;
    }
  });

  test('without a folder, the chat that mounts a computer keeps the details panel button', () => {
    // Drive off, and on with a Bot that keeps no folder (My Kortix keeps none).
    for (const drive of [false, true]) {
      drives = drive;
      computer = COMPUTER;
      try {
        expect(buttonLabels(render(<BotView projectId={PROJECT} botId="ledger" />))).toContain('Details');
      } finally {
        drives = false;
        computer = null;
      }
    }
  });

  test('without a folder the panel lists the chat\'s Browser, Files and Terminal', () => {
    computer = COMPUTER;
    try {
      const html = render(<BotPanel projectId={PROJECT} bot={{ ...BOT, drive_path: '/Agents/ledger' }} folder={false} onClose={() => {}} />);
      expect(html).toMatch(/<h2[^>]*>Details<\/h2>/);
      expect([...html.matchAll(/<button\b[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]*)<\/button>/g)].map((m) => m[1])).toEqual(
        expect.arrayContaining(['Browser', 'Files', 'Terminal']),
      );
      expect(html).not.toMatch(/<h2[^>]*>Folder<\/h2>/);
    } finally {
      computer = null;
    }
  });

  test('with its own Drive folder the details panel button opens the folder', () => {
    drives = true;
    bot = { ...BOT, drive_path: '/Agents/ledger' };
    try {
      expect(buttonLabels(render(<BotView projectId={PROJECT} botId="ledger" />))).toContain('Details');
    } finally {
      drives = false;
      bot = BOT;
    }
  });

  test('the panel is the Folder: no task list, add field or Suggest tasks', () => {
    const html = render(<BotPanel projectId={PROJECT} bot={{ ...BOT, drive_path: '/Agents/ledger' }} folder onClose={() => {}} />);
    expect(html).toMatch(/<h2[^>]*>Folder<\/h2>/);
    expect(html).not.toMatch(/>Tasks</);
    expect(html).not.toContain('Add a task');
    expect(html).not.toContain('Suggest tasks');
    expect(html).not.toContain('Scheduled');
  });
});
