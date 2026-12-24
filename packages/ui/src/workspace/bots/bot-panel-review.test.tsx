import type { Bot, ChangeRequest } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

const ROW = {
  cr_id: 'cr-1', number: 7, title: 'Add the orders page', status: 'merged', metadata: {},
  created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
} as unknown as ChangeRequest;
const api = await import('../../files/project/api/change-requests');
mock.module('../../files/project/api/change-requests', () => ({ ...api, fetchChangeRequests: async () => ({ change_requests: [ROW], next_cursor: null }) }));

const page = new Window({ url: 'https://app.example.test' });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: page });
for (const key of ['document', 'navigator', 'localStorage', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement', 'SVGElement', 'ShadowRoot', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'])
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (page as unknown as Record<string, unknown>)[key] });

const { BotPanelReview } = await import('./bot-panel-review');
const { AgentPanelProvider } = await import('./agent-panel-context');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { createRoot } = await import('react-dom/client');

test('a row names its state on the icon, and a click opens the change', async () => {
  const host = page.document.createElement('div');
  page.document.body.append(host);
  const root = createRoot(host as unknown as Element);
  const panel = { projectId: 'project-1', bot: { bot_id: 'ledger', name: 'Ledger' } as Bot, agentName: 'ledger', folder: false, sessions: [], open: () => {}, pins: {} as never };
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await act(async () =>
    root.render(
      <IntlTestProvider>
        <TestUiHost params={{ id: 'project-1' }} pathname="/workspaces/project-1/agent/ledger">
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <TooltipProvider>
              <AgentPanelProvider value={panel}>
                <BotPanelReview />
              </AgentPanelProvider>
            </TooltipProvider>
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  await settle();
  const row = host.querySelector('li')!;
  expect(row.textContent).toContain('Add the orders page');
  expect(row.querySelector('.sr-only')!.textContent).toBe('Merged');
  // Opening one looks for it in every cached list first, this list included.
  await import('../../files/project/components/change-request-detail-dialog');
  await act(async () => row.querySelector('button')!.click());
  await settle();
  expect(page.document.querySelector('[role="dialog"]')?.textContent).toContain('Add the orders page');
  await act(async () => root.unmount());
});
