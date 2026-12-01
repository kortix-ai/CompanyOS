import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ScheduledTriggerCall, SchedulingState, UnifiedTrigger, WorkspaceSchedulingState } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';

import { SessionSchedulingPauseCard } from './scheduling-pause-card';

const PROJECT = 'synthetic-project';
const LOOP = 'reminder.0123456789ab';
const LIVE: WorkspaceSchedulingState = {
  paused: true,
  account_paused: true,
  project_paused: false,
  can_resume_account: true,
  can_resume_project: true,
  can_exempt: true,
};
// The call's own state: an agent's credential, so every right reads false.
const REPORTED: SchedulingState = { ...LIVE, exempt: false, can_resume_account: false, can_resume_project: false, can_exempt: false };
const armed: ScheduledTriggerCall = { kind: 'reminder', id: LOOP, sessionId: 'synthetic-session', scheduling: REPORTED };
const row = (extra: Partial<UnifiedTrigger> = {}) => ({ id: LOOP, enabled: true, source: { type: 'schedule' }, ...extra }) as UnifiedTrigger;

function draw(options: { live?: WorkspaceSchedulingState; rows?: UnifiedTrigger[]; triggers?: ScheduledTriggerCall[] }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (options.live) client.setQueryData(qk.project.schedulingState(PROJECT), options.live);
  if (options.rows) {
    // Each held row is read by itself; a row not in `rows` reads as removed (null).
    for (const trigger of options.triggers ?? [armed]) {
      client.setQueryData(qk.project.scheduledTrigger(PROJECT, trigger.id), options.rows.find((r) => r.id === trigger.id) ?? null);
    }
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SessionSchedulingPauseCard projectId={PROJECT} triggers={options.triggers ?? [armed]} />
    </QueryClientProvider>,
  );
}

describe('SessionSchedulingPauseCard', () => {
  test('paused, with both rights: the reminder sentence, Resume and "Run just this one"', () => {
    const html = draw({ live: LIVE, rows: [row()] });
    expect(html).toContain('Triggers are paused');
    expect(html).toContain('This reminder is saved');
    expect(html).toContain('Resume all triggers');
    expect(html).toContain('Run just this one');
  });

  test('no rights while the account is paused: no buttons, and it names who can resume', () => {
    const html = draw({ live: { ...LIVE, can_resume_account: false, can_resume_project: false, can_exempt: false }, rows: [row()] });
    expect(html).toContain('An owner or admin can resume them.');
    expect(html).not.toContain('Resume all triggers');
    expect(html).not.toContain('Run just this one');
  });

  test('a webhook row: Resume only, no dead-end "Run just this one"', () => {
    const hook: ScheduledTriggerCall = { kind: 'runtime', id: 'trigger.0123456789ab', scheduling: REPORTED };
    const html = draw({ live: LIVE, rows: [row({ id: hook.id, source: { type: 'webhook' } })], triggers: [hook] });
    expect(html).toContain('This trigger is saved');
    expect(html).toContain('Resume all triggers');
    expect(html).not.toContain('Run just this one');
  });

  test('a row paused by itself or auto-paused: Resume only, no "Run just this one"', () => {
    for (const extra of [{ enabled: false }, { auto_paused: true }]) {
      const html = draw({ live: LIVE, rows: [row(extra)] });
      expect(html).toContain('Resume all triggers');
      expect(html).not.toContain('Run just this one');
    }
  });

  test('a viewer with neither right gets the link to the row on its Triggers page', () => {
    const html = draw({ live: { ...LIVE, can_resume_account: false, can_resume_project: false, can_exempt: false }, rows: [row()] });
    expect(html).toContain('View triggers');
  });

  test('the stored row is exempt: the quiet line only', () => {
    const html = draw({ live: LIVE, rows: [row({ pause_exempt: true })] });
    expect(html).toContain('Runs while triggers are paused');
    expect(html).not.toContain('Resume all triggers');
  });

  test('resumed, live state not loaded, row removed, or no reported state: nothing', () => {
    expect(draw({ live: { ...LIVE, paused: false, account_paused: false }, rows: [row()] })).toBe('');
    expect(draw({ rows: [row()] })).toBe('');
    expect(draw({ live: LIVE, rows: [] })).toBe('');
    expect(draw({ live: LIVE, rows: [row()], triggers: [{ ...armed, scheduling: null }] })).toBe('');
  });
});
