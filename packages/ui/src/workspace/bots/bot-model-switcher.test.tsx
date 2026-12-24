import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { ApiError, type Bot } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { IntlTestProvider } from '../../test-utils/intl';

// Synthetic values only.
const PROJECT = 'project-1';
const PROVIDERS = {
  all: [
    {
      id: 'kortix',
      name: 'Kortix',
      models: {
        'model-a': { name: 'Model A', variants: { low: {}, high: {} } },
        'model-b': { name: 'Model B', variants: { low: {}, high: {} } },
      },
    },
  ],
  connected: ['kortix'],
  default: { kortix: 'model-a' },
};

const access = { use: true, configure: true, share: true };
const normalBot: Pick<Bot, 'bot_id' | 'model' | 'access' | 'builtin'> = {
  bot_id: 'ledger',
  model: null,
  access,
  builtin: false,
};
const builtinBot: Pick<Bot, 'bot_id' | 'model' | 'access' | 'builtin'> = {
  bot_id: 'mykortix',
  model: null,
  access,
  builtin: true,
};

let selector: Record<string, unknown> | undefined;
let configData: { editable: boolean; block: Record<string, unknown> | null } = { editable: true, block: null };
let toasts: string[] = [];
let updateCalls: { input: unknown; options?: { onError?: (error: unknown) => void; onSettled?: () => void } }[] = [];
let saveCalls: { block: unknown; options?: { onError?: (error: unknown) => void } }[] = [];

const realToast = await import('../../primitives/toast');
mock.module('../../primitives/toast', () => ({
  ...realToast,
  errorToast: (message: string) => {
    toasts.push(message);
  },
}));
mock.module('../../internal/hooks/projects/use-agent-config', () => ({
  agentConfigQueryKey: (projectId: string, agentName: string) => ['agent-config', projectId, agentName],
  useAgentConfig: () => ({ data: configData, isFetching: false }),
  useUpdateAgentConfig: () => ({
    mutate: (block: unknown, options?: { onError?: (error: unknown) => void }) => {
      saveCalls.push({ block, options });
    },
    isPending: false,
  }),
}));
const realSdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useUpdateBot: () => ({
    mutate: (
      input: unknown,
      options?: { onError?: (error: unknown) => void; onSettled?: () => void },
    ) => {
      updateCalls.push({ input, options });
    },
    isPending: false,
  }),
  useModelDefaults: () => ({
    resolveDefaultFor: () => undefined,
    accountDefault: null,
    setAccountDefault: async () => {},
  }),
  useRuntimeProviders: () => ({ data: PROVIDERS, isLoading: false }),
}));
mock.module('../../session/models/model-selector', () => ({
  ModelSelector: (props: Record<string, unknown>) => {
    selector = props;
    return createElement('div', { 'data-testid': 'model-selector' });
  },
}));

const { BotModelSwitcher } = await import('./bot-model-switcher');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const rendered: ReactTestRenderer[] = [];
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

async function draw(bot: Pick<Bot, 'bot_id' | 'model' | 'access' | 'builtin'>) {
  selector = undefined;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      createElement(
        IntlTestProvider,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(BotModelSwitcher as ComponentType<Record<string, unknown>>, { projectId: PROJECT, bot }),
        ),
      ),
    );
    await tick();
  });
  rendered.push(renderer);
  const props = selector as Record<string, unknown> | undefined;
  if (!props) throw new Error('ModelSelector did not render');
  return props;
}

beforeEach(() => {
  selector = undefined;
  configData = { editable: true, block: { behavior: { variant: 'low' } } };
  toasts = [];
  updateCalls = [];
  saveCalls = [];
});

afterEach(async () => {
  await act(async () => {
    for (const renderer of rendered.splice(0)) renderer.unmount();
  });
});

describe('BotModelSwitcher', () => {
  test('shows the built-in My Kortix model read-only and sends no Bot or Thinking write', async () => {
    const props = await draw(builtinBot);

    expect(props.disabled).toBe(true);
    expect((props.reasoning as { onVariantChange?: unknown }).onVariantChange).toBeUndefined();

    await act(async () => {
      (props.onSelect as (model: { providerID: string; modelID: string }) => void)({
        providerID: 'kortix',
        modelID: 'model-b',
      });
    });
    expect(updateCalls).toHaveLength(0);
    expect(saveCalls).toHaveLength(0);
    expect(toasts).toEqual([]);
  });

  test('saves a normal agent model and shows the server reason when the save fails', async () => {
    const props = await draw(normalBot);

    expect(props.disabled).toBe(false);
    expect(typeof (props.reasoning as { onVariantChange?: unknown }).onVariantChange).toBe('function');

    await act(async () => {
      (props.onSelect as (model: { providerID: string; modelID: string }) => void)({
        providerID: 'kortix',
        modelID: 'model-b',
      });
    });
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]!.input).toEqual({ botId: 'ledger', input: { model: 'model-b' } });

    await act(async () => {
      updateCalls[0]!.options?.onError?.(
        new ApiError('Only the agent owner or a person who may edit agents changes it.', {
          status: 403,
          code: 'bot_forbidden',
        }),
      );
    });
    expect(toasts).toEqual(['Only the agent owner or a person who may edit agents changes it.']);
  });

  test('shows the server reason when a Thinking save fails, and falls back on an empty error', async () => {
    const props = await draw(normalBot);
    const onVariantChange = (props.reasoning as { onVariantChange: (variant: string | null) => void }).onVariantChange;

    await act(async () => {
      onVariantChange('high');
    });
    expect(saveCalls).toHaveLength(1);

    await act(async () => {
      saveCalls[0]!.options?.onError?.(
        new ApiError('My Kortix is built in: Kortix maintains its prompt, tools and model.', {
          status: 409,
          code: 'builtin_agent_managed',
        }),
      );
    });
    expect(toasts).toEqual(['My Kortix is built in: Kortix maintains its prompt, tools and model.']);

    await act(async () => {
      saveCalls[0]!.options?.onError?.(new ApiError(''));
    });
    expect(toasts).toEqual([
      'My Kortix is built in: Kortix maintains its prompt, tools and model.',
      'Could not change the model.',
    ]);
  });
});
