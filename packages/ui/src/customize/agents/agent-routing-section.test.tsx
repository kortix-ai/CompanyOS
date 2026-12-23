import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query';

const win = new Window({ url: 'https://example.test/' });
for (const key of ['window', 'document', 'navigator', 'MutationObserver', 'getComputedStyle', 'HTMLElement', 'Element', 'Node']) {
  const value: unknown = Reflect.get(win, key);
  Object.defineProperty(globalThis, key, {
    value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value,
    configurable: true,
  });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
notifyManager.setScheduler(queueMicrotask);

/**
 * KRTX-5962: an agent follows the workspace's Routing until it gets its own
 * backup models, and Reset returns it. The SDK is the boundary; synthetic data only.
 */
type Chain = { models: string[]; fallbackOn: string };
let agents: Record<string, Chain>;
let canWrite: boolean;
let saved: unknown[];
let reset: unknown[];

const idle = { isPending: false, variables: undefined };
const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  previewGatewayRoute: async (_project: string, { requestedModel }: { requestedModel: string }) => ({
    route: { policyId: 'project:default', primaryModel: requestedModel, fallbackModels: ['acme/backup'], fallbackOn: 'transient' },
    models: [{ model: requestedModel, available: requestedModel !== 'acme/off' }, { model: 'acme/backup', available: true }],
  }),
}));
const realReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realReact,
  useGatewayRoutingPolicy: () => ({
    data: { agents, effective: { defaultModel: 'acme/main', defaultFallback: { models: [], fallbackOn: 'transient' } } },
    setAgent: { ...idle, mutate: (input: unknown) => saved.push(input) },
    resetAgent: { ...idle, mutate: (name: unknown) => reset.push(name) },
  }),
  useModelDefaults: () => ({ resolveDefaultFor: () => undefined }),
  useProjectModels: () => [],
}));
mock.module('../../internal/lib/use-project-can', () => ({ useProjectCan: () => ({ allowed: canWrite }) }));
const { AgentRoutingSection } = await import('./agent-routing-section');

let root: Root;
let host: HTMLElement;
const show = async () => {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <AgentRoutingSection projectId="synthetic-project" agentName="reviewer" />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await Bun.sleep(0);
  });
};
const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);

beforeEach(() => {
  agents = {};
  canWrite = true;
  saved = [];
  reset = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

test('an agent with no chain shows the inherited one, and Use my own starts from it', async () => {
  agents = { writer: { models: ['acme/other'], fallbackOn: 'any-error' } };
  await show();
  expect(host.textContent).toContain('Follows the workspace routing.');
  expect(host.textContent).toContain('acme/backup');
  expect(host.textContent).not.toContain('acme/other');
  expect(button('Use workspace routing')).toBeUndefined();
  await act(async () => button('Use my own')?.click());
  expect(saved).toEqual([{ agentName: 'reviewer', chain: { models: ['acme/backup'], fallbackOn: 'transient' } }]);
});

test("an agent's own chain is shown in order, edited as a whole, and reset by name", async () => {
  agents = { reviewer: { models: ['acme/second', 'acme/off'], fallbackOn: 'any-error' } };
  await show();
  const text = host.textContent ?? '';
  expect(text).toContain('Set for this agent.');
  expect(text.indexOf('acme/second')).toBeLessThan(text.indexOf('acme/off'));
  // The model no request can reach (turned off, or not connected) is marked.
  expect(host.querySelectorAll('[role="img"][aria-label="Provider not connected"]')).toHaveLength(1);
  await act(async () => button('Remove acme/second')?.click());
  expect(saved).toEqual([{ agentName: 'reviewer', chain: { models: ['acme/off'], fallbackOn: 'any-error' } }]);
  await act(async () => button('Use workspace routing')?.click());
  expect(reset).toEqual(['reviewer']);
});

test('a person who may not change models sees the chain without controls', async () => {
  canWrite = false;
  agents = { reviewer: { models: ['acme/second'], fallbackOn: 'any-error' } };
  await show();
  expect(host.textContent).toContain('acme/second');
  for (const label of ['Use workspace routing', 'Use my own', 'Add', 'Remove acme/second']) {
    expect(button(label)).toBeUndefined();
  }
});
