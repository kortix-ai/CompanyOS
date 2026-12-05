import { expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FlatModel } from '@kortix/sdk/react';
import { IntlTestProvider } from '../../test-utils/intl';
import { TooltipProvider } from '../../primitives/tooltip';
import { SessionIdsProvider } from '../../providers/session-ids';
import { ModelSelector, type ModelSelectorProps } from './model-selector';
import { accountStateKeys } from '../../internal/billing/use-account-state';

const SYNTHETIC_MODEL: FlatModel = {
  providerID: 'kortix',
  providerName: 'Kortix',
  modelID: 'synthetic/model-one',
  modelName: 'Synthetic Model One',
};

function render(props: Partial<ModelSelectorProps>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(accountStateKeys.state(), {});
  return renderToStaticMarkup(
    <IntlTestProvider locale="en" onError={() => {}}>
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ModelSelector models={[]} selectedModel={null} onSelect={() => {}} {...props} />
        </TooltipProvider>
      </QueryClientProvider>
    </IntlTestProvider>,
  );
}

test('the model trigger distinguishes a pending catalog from an empty catalog', () => {
  const pending = render({ modelsLoading: true });
  expect(pending).not.toContain('No model');
  expect(pending).toContain('aria-label="Loading models"');
  expect(render({ modelsLoading: false })).toContain('No model');
});

// KRTX-5451: the list waited on the project row and the billing account
// state, which no model row reads, and spun over a catalog already loaded.
test('a loaded catalog renders while other project reads are still in flight', () => {
  const html = renderToStaticMarkup(
    <SessionIdsProvider projectId="synthetic-project">
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={new QueryClient()}>
          <TooltipProvider>
            <ModelSelector
              appearance="inline"
              models={[SYNTHETIC_MODEL]}
              selectedModel={null}
              onSelect={() => {}}
            />
          </TooltipProvider>
        </QueryClientProvider>
      </IntlTestProvider>
    </SessionIdsProvider>,
  );

  expect(html).not.toContain('aria-label="Loading models"');
  expect(html).toContain('title="synthetic/model-one"');
});

test('a failed catalog offers a retry instead of "No models available"', () => {
  const failed = render({ appearance: 'inline', onRetryModels: () => {} });
  expect(failed).toContain('Could not load models');
  expect(failed).toContain('Try again');
  expect(failed).not.toContain('No models available');

  expect(render({ appearance: 'inline' })).toContain('No models available');
});
