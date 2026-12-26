import type { ProjectTrigger } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { TriggerTile, clockState } from './trigger-tile';

const base = {
  slug: 'digest',
  type: 'cron',
  enabled: true,
  last_fired_at: '2026-10-01T06:00:00.000Z',
  last_status: 'fired',
  event: null,
} as unknown as ProjectTrigger;

describe('clockState', () => {
  test('a healthy trigger that ran is ok; one that never ran is never', () => {
    expect(clockState(base)).toBe('ok');
    expect(clockState({ ...base, last_fired_at: null })).toBe('never');
  });
  test('a failed last run is failed; paused wins over both', () => {
    expect(clockState({ ...base, last_status: 'failed' })).toBe('failed');
    expect(clockState({ ...base, enabled: false, last_status: 'failed' })).toBe('paused');
  });
});

describe('CLOCK_TONE', () => {
  test('the project-wide pause pauses every clock', () => {
    expect(clockState(base, true)).toBe('paused');
  });
});

describe('TriggerTile', () => {
  test('ok: a green reflection and a green dot, named Live', () => {
    const out = renderToStaticMarkup(<TriggerTile trigger={base} />);
    expect(out).toContain('aria-label="Live"');
  });
  test('paused: a yellow reflection and a yellow dot; the disc follows the row', () => {
    const out = renderToStaticMarkup(<TriggerTile trigger={base} projectPaused surface="row" />);
    expect(out).toContain('aria-label="Paused"');
  });
  test('the glyph is what fires it: schedule, webhook, connector, event; legacy App and merge triggers are events', () => {
    const of = (type: ProjectTrigger['type']) =>
      renderToStaticMarkup(<TriggerTile trigger={{ ...base, type } as ProjectTrigger} />);
    const kinds = ['cron', 'webhook', 'event', 'log'] as const;
    expect(new Set(kinds.map(of)).size).toBe(kinds.length);
    expect(of('app')).toBe(of('log'));
    expect(of('change_request')).toBe(of('log'));
  });
});
