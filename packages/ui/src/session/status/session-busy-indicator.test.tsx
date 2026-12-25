import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { SessionBusyIndicator } from './session-busy-indicator';

describe('SessionBusyIndicator', () => {
  test('draws nothing without an honest status, elapsed time or retry label', () => {
    expect(renderToStaticMarkup(<SessionBusyIndicator />)).toBe('');
    expect(renderToStaticMarkup(<SessionBusyIndicator statusText="   " />)).toBe('');
    expect(renderToStaticMarkup(<SessionBusyIndicator statusText="   " elapsedLabel=" " />)).toBe('');
  });

  test('never invents the old Thinking fallback', () => {
    for (const markup of [
      renderToStaticMarkup(<SessionBusyIndicator />),
      renderToStaticMarkup(<SessionBusyIndicator statusText="   " />),
    ]) {
      expect(markup).not.toContain('Thinking');
      expect(markup).not.toContain('role="status"');
    }
  });

  test('renders the supplied status text', () => {
    const markup = renderToStaticMarkup(<SessionBusyIndicator statusText="Running tests" />);
    expect(markup).toContain('Running tests');
    expect(markup).not.toContain('Thinking');
    expect(markup).toContain('aria-live="polite"');
  });

  test('retryLabel wins over statusText and suppresses the shimmer', () => {
    const markup = renderToStaticMarkup(
      <SessionBusyIndicator statusText="Running tests" retryLabel="Waiting to retry" />,
    );
    expect(markup).toContain('Waiting to retry');
    expect(markup).not.toContain('Running tests');
    expect(markup).not.toContain('bg-clip-text');
  });

  test('omitting elapsed renders no trailing element', () => {
    const markup = renderToStaticMarkup(<SessionBusyIndicator statusText="Running tests" />);
    expect(markup).not.toContain('tabular-nums');
  });

  test('an elapsed-only active turn renders the clock without invented copy', () => {
    const markup = renderToStaticMarkup(<SessionBusyIndicator elapsedLabel="24s" />);
    expect(markup).toContain('24s');
    expect(markup).not.toContain('Thinking');
  });

  // Regression: the elapsed counter used to be concatenated into `statusText`,
  // so the phrase markup changed once a second. The clock stays its own span.
  test('elapsed time ticks without changing the phrase', () => {
    const at21 = renderToStaticMarkup(
      <SessionBusyIndicator statusText="Running tests" elapsedLabel="21s" />,
    );
    const at22 = renderToStaticMarkup(
      <SessionBusyIndicator statusText="Running tests" elapsedLabel="22s" />,
    );
    expect(at21).toContain('21s');
    expect(at22).toContain('22s');
    expect(at21).toContain('tabular-nums');
    expect(at21.replace('21s', 'X')).toBe(at22.replace('22s', 'X'));
  });
});
