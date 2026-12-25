import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { ProviderFailureRecovery } from './provider-failure-recovery';

const noop = () => {};
const render = (props: Partial<Parameters<typeof ProviderFailureRecovery>[0]>) =>
  renderToStaticMarkup(
    <ProviderFailureRecovery
      pendingPrompt={null}
      isRetrying={false}
      onRetry={noop}
      onCopy={noop}
      onDelete={noop}
      {...props}
    />,
  );

describe('ProviderFailureRecovery', () => {
  test('an established session never says "No saved prompt is available" and hides Copy prompt', () => {
    const html = render({ established: true });
    expect(html).not.toContain('No saved prompt is available.');
    expect(html).not.toContain('Copy prompt');
    expect(html).toContain('Retry');
    expect(html).toContain('Delete');
  });

  test('a new session without a saved prompt still explains that none is available', () => {
    const html = render({ established: false });
    expect(html).toContain('No saved prompt is available.');
  });
});
