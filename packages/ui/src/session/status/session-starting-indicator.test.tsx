import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { IntlTestProvider } from '../../test-utils/intl';
import { SESSION_BUSY_ROW_CLASS } from './session-busy-indicator';
import { SessionStartingIndicator } from './session-starting-indicator';

describe('SessionStartingIndicator', () => {
  test('is an honest Starting row with no busy animation', () => {
    const markup = renderToStaticMarkup(
      <IntlTestProvider locale="en" onError={() => {}}>
        <SessionStartingIndicator />
      </IntlTestProvider>,
    );
    expect(markup).toContain('data-testid="session-starting-indicator"');
    expect(markup).toContain('Starting…');
    expect(markup).not.toContain('Thinking');
    expect(markup).not.toContain('session-busy-indicator');
    // No orb, dot matrix or shimmer while the computer boots.
    expect(markup).not.toContain('bg-clip-text');
    expect(markup).not.toContain('dot-matrix');
  });

  test('uses the exact busy-row geometry so handover cannot move a pixel', () => {
    const markup = renderToStaticMarkup(
      <IntlTestProvider locale="en" onError={() => {}}>
        <SessionStartingIndicator />
      </IntlTestProvider>,
    );
    for (const token of SESSION_BUSY_ROW_CLASS.split(' ')) {
      expect(markup).toContain(token);
    }
    expect(markup).toContain('leading-5');
  });
});
