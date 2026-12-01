import { describe, expect, test } from 'bun:test';

import type { ToolCallBlock } from '../../session-log/types';
import type { SchedulingState, WorkspaceSchedulingState } from '../../rest/projects-client/scheduling';
import {
  pausedScheduledTriggers,
  schedulingPauseNotice,
  toolCallScheduledTriggers,
  type ScheduledTriggerCall,
  type SchedulingPauseNoticeRow,
} from './scheduled-triggers';

const PAUSED: SchedulingState = {
  paused: true,
  account_paused: false,
  project_paused: true,
  exempt: false,
  can_resume_account: false,
  can_resume_project: false,
  can_exempt: false,
};
const SESSION = '0f8b6a52-3c1d-4e8a-9b7f-2a6c5d4e3f21';

const block = (overrides: Partial<ToolCallBlock>): ToolCallBlock =>
  ({ id: 'b1', type: 'tool_call', call_id: 'c1', name: 'bash', kind: 'bash', input: {}, status: 'complete', ...overrides }) as ToolCallBlock;
const text = (value: string, exit_code: number | undefined = 0) => ({ content: [{ type: 'text' as const, text: value }], is_error: false, exit_code });

describe('toolCallScheduledTriggers: the kortix_schedules tool', () => {
  const schedules = (action: string, result: unknown) =>
    block({ name: 'kortix_schedules', kind: 'other' as ToolCallBlock['kind'], input: { action }, result: text(JSON.stringify(result), undefined) });

  test('a follow-up it set names its loop, its session, and the scheduling state', () => {
    const call = schedules('follow_up', {
      ok: true,
      tool: 'kortix_schedules',
      action: 'follow_up',
      card: { title: 'Follow-up set: in 3h', status: 'needs_you' },
      data: { id: 'reminder.0123456789ab', scheduling: PAUSED, trigger_ref: { kind: 'reminder', id: 'reminder.0123456789ab', session_id: SESSION } },
    });
    expect(toolCallScheduledTriggers(call)).toEqual([{ kind: 'reminder', id: 'reminder.0123456789ab', sessionId: SESSION, scheduling: PAUSED }]);
  });

  test('an older result without trigger_ref still names an armed row, with no state', () => {
    const call = schedules('create', { ok: true, tool: 'kortix_schedules', action: 'create', card: { title: 'x', status: 'done' }, data: { id: 'trigger.0123456789ab' } });
    expect(toolCallScheduledTriggers(call)).toEqual([{ kind: 'runtime', id: 'trigger.0123456789ab', scheduling: null }]);
  });

  test('a resume of a loop or a runtime trigger names its row and the state it reported', () => {
    const call = schedules('resume', {
      ok: true,
      tool: 'kortix_schedules',
      action: 'resume',
      card: { title: 'Running again', status: 'needs_you' },
      data: { id: 'trigger.0123456789ab', scheduling: PAUSED, trigger_ref: { kind: 'runtime', id: 'trigger.0123456789ab' } },
    });
    expect(toolCallScheduledTriggers(call)).toEqual([{ kind: 'runtime', id: 'trigger.0123456789ab', scheduling: PAUSED }]);
  });

  test('a pause or a removal arms nothing', () => {
    for (const action of ['pause', 'remove', 'delete', 'run_now']) {
      expect(toolCallScheduledTriggers(schedules(action, { ok: true, tool: 'kortix_schedules', action, card: { title: 'x', status: 'done' }, data: { id: 'trigger.0123456789ab', scheduling: PAUSED } }))).toEqual([]);
    }
  });

  test('a refusal, a list, or a call that failed arms nothing', () => {
    expect(toolCallScheduledTriggers(schedules('follow_up', { ok: false, tool: 'kortix_schedules', action: 'follow_up', card: { title: 'x', status: 'error' } }))).toEqual([]);
    expect(toolCallScheduledTriggers(schedules('list', { ok: true, tool: 'kortix_schedules', action: 'list', card: { title: 'x', status: 'done' }, data: { id: 'trigger.0123456789ab' } }))).toEqual([]);
    expect(toolCallScheduledTriggers({ ...schedules('follow_up', {}), status: 'error' })).toEqual([]);
  });
});

describe('toolCallScheduledTriggers: a shell `kortix loop` or `kortix triggers add`', () => {
  test('--json output: the id, the session and the scheduling state', () => {
    const output = JSON.stringify({ id: 'reminder.0123456789ab', session_id: SESSION, state: 'active', scheduling: PAUSED }, null, 2);
    const call = block({ input: { command: 'kortix loop "Did the deploy finish?" --in 30m --json' }, result: text(output) });
    expect(toolCallScheduledTriggers(call)).toEqual([{ kind: 'reminder', id: 'reminder.0123456789ab', sessionId: SESSION, scheduling: PAUSED }]);
  });

  test('a runtime trigger into a session reads its target; two commands give two rows', () => {
    const one = JSON.stringify({ id: 'trigger.0123456789ab', target: { kind: 'session', session_id: SESSION }, scheduling: PAUSED }, null, 2);
    const two = JSON.stringify({ id: 'reminder.ba9876543210', session_id: SESSION }, null, 2);
    const call = block({
      input: { command: `cd /workspace && kortix triggers add "Check CI" --runtime --every 1h --json; kortix loops add "Ping" --in 2h --json` },
      result: text(`${one}\n${two}\n`),
    });
    expect(toolCallScheduledTriggers(call)).toEqual([
      { kind: 'runtime', id: 'trigger.0123456789ab', sessionId: SESSION, scheduling: PAUSED },
      { kind: 'reminder', id: 'reminder.ba9876543210', sessionId: SESSION, scheduling: null },
    ]);
  });

  test('plain output (no --json) names no row: the text carries no scheduling state', () => {
    const output = `\n✓ Loop set reminder.0123456789ab\n  session ${SESSION}\n  repeat  once in 30m\n  remove  kortix loops rm reminder.0123456789ab\n! Saved, but triggers are paused for this workspace: it will not run until they resume.\n`;
    const call = block({ input: { command: 'kortix loop "Did it arrive?" --in 30m' }, result: text(output) });
    expect(toolCallScheduledTriggers(call)).toEqual([]);
  });

  test('a listing chained after the create adds no row: only the create\'s own JSON counts', () => {
    const created = JSON.stringify({ id: 'reminder.0123456789ab', session_id: SESSION, scheduling: PAUSED }, null, 2);
    const listed = JSON.stringify(
      [
        { id: 'reminder.0123456789ab', session_id: SESSION, state: 'active' },
        { id: 'reminder.ffffffffffff', session_id: SESSION, state: 'active', scheduling: PAUSED },
      ],
      null,
      2,
    );
    const call = block({
      input: { command: 'kortix loop "Did it land?" --in 30m --json && kortix loops ls --json' },
      result: text(`${created}\n${listed}\n`),
    });
    expect(toolCallScheduledTriggers(call)).toEqual([{ kind: 'reminder', id: 'reminder.0123456789ab', sessionId: SESSION, scheduling: PAUSED }]);
  });

  test('a read before the create adds no row either', () => {
    const shown = JSON.stringify({ id: 'trigger.aaaaaaaaaaaa', scheduling: PAUSED });
    const created = JSON.stringify({ id: 'reminder.0123456789ab', session_id: SESSION, scheduling: PAUSED });
    const call = block({
      input: { command: 'kortix triggers show trigger.aaaaaaaaaaaa --json; kortix loop "Ping; then stop" --in 1h --json' },
      result: text(`${shown}\n${created}\n`),
    });
    expect(toolCallScheduledTriggers(call)).toEqual([{ kind: 'reminder', id: 'reminder.0123456789ab', sessionId: SESSION, scheduling: PAUSED }]);
  });

  test('bash -c "kortix loop …" and sh -lc read the script inside', () => {
    const created = JSON.stringify({ id: 'reminder.0123456789ab', session_id: SESSION, scheduling: PAUSED });
    for (const command of [`bash -c "kortix loop 'Check CI' --every 1h --json"`, `/bin/sh -lc 'cd /workspace && kortix loop "Check CI" --every 1h --json'`]) {
      const call = block({ input: { command }, result: text(created) });
      expect(toolCallScheduledTriggers(call)).toEqual([{ kind: 'reminder', id: 'reminder.0123456789ab', sessionId: SESSION, scheduling: PAUSED }]);
    }
  });

  test('global flags before the subcommand: kortix --json loop, kortix --host dev triggers add', () => {
    const created = JSON.stringify({ id: 'reminder.0123456789ab', session_id: SESSION, scheduling: PAUSED });
    const runtime = JSON.stringify({ id: 'trigger.0123456789ab', target: { kind: 'session', session_id: SESSION }, scheduling: PAUSED });
    expect(toolCallScheduledTriggers(block({ input: { command: 'kortix --json loop "x" --in 1h' }, result: text(created) }))).toEqual([
      { kind: 'reminder', id: 'reminder.0123456789ab', sessionId: SESSION, scheduling: PAUSED },
    ]);
    expect(
      toolCallScheduledTriggers(block({ input: { command: 'kortix --host dev triggers add "x" --runtime --in 1h --json' }, result: text(runtime) })),
    ).toEqual([{ kind: 'runtime', id: 'trigger.0123456789ab', sessionId: SESSION, scheduling: PAUSED }]);
  });

  test('--project and --workspace take a value before the subcommand too', () => {
    const created = JSON.stringify({ id: 'reminder.0123456789ab', session_id: SESSION, scheduling: PAUSED });
    for (const command of ['kortix --project p1 loop "x" --in 1h --json', 'kortix --workspace p1 --host dev loop "x" --in 1h --json', 'kortix --project=p1 loop "x" --in 1h --json']) {
      expect(toolCallScheduledTriggers(block({ input: { command }, result: text(created) }))).toEqual([
        { kind: 'reminder', id: 'reminder.0123456789ab', sessionId: SESSION, scheduling: PAUSED },
      ]);
    }
  });

  test('another command, a mention in text, a failed command or one still running arms nothing', () => {
    const id = text('reminder.0123456789ab');
    expect(toolCallScheduledTriggers(block({ input: { command: 'kortix loops ls' }, result: id }))).toEqual([]);
    expect(toolCallScheduledTriggers(block({ input: { command: 'echo "kortix loop x --in 1h"' }, result: id }))).toEqual([]);
    expect(toolCallScheduledTriggers(block({ input: { command: 'kortix loop "x" --in 1h' }, result: text('Error', 1) }))).toEqual([]);
    expect(toolCallScheduledTriggers(block({ input: { command: 'kortix loop "x" --in 1h' }, status: 'running', result: undefined }))).toEqual([]);
  });
});

const LIVE_PAUSED: WorkspaceSchedulingState = {
  paused: true,
  account_paused: true,
  project_paused: false,
  can_resume_account: true,
  can_resume_project: true,
  can_exempt: true,
};
const LIVE_RUNNING: WorkspaceSchedulingState = { ...LIVE_PAUSED, paused: false, account_paused: false };
const SEEN_RUNNING: SchedulingState = { ...PAUSED, paused: false, account_paused: false, project_paused: false };

const armed = (scheduling: SchedulingState | null, id = 'reminder.0123456789ab', kind: ScheduledTriggerCall['kind'] = 'reminder'): ScheduledTriggerCall => ({
  kind,
  id,
  sessionId: SESSION,
  scheduling,
});
const schedule = (id: string, extra: Partial<SchedulingPauseNoticeRow> = {}): SchedulingPauseNoticeRow => ({ id, enabled: true, source: { type: 'schedule' }, ...extra });

describe('pausedScheduledTriggers', () => {
  test('keeps only rows the call reported held: paused and not exempt', () => {
    const held = armed(PAUSED);
    expect(pausedScheduledTriggers([held, armed(SEEN_RUNNING, 'reminder.aaaaaaaaaaaa'), armed(null, 'reminder.bbbbbbbbbbbb'), armed({ ...PAUSED, exempt: true }, 'reminder.cccccccccccc')])).toEqual([held]);
  });
});

describe('schedulingPauseNotice: the card under a call, web and mobile alike', () => {
  const rows = [schedule('reminder.0123456789ab')];

  test('reported paused, live paused, row there: shows, with both actions for a viewer who holds both rights', () => {
    expect(schedulingPauseNotice({ triggers: [armed(PAUSED)], live: LIVE_PAUSED, rows })).toEqual({
      kind: 'paused',
      pending: [armed(PAUSED)],
      resume: { account: true, project: false },
      canResume: true,
      canExempt: true,
    });
  });

  test('a call with no reported state draws nothing (old transcripts, shell text output)', () => {
    expect(schedulingPauseNotice({ triggers: [armed(null)], live: LIVE_PAUSED, rows }).kind).toBe('hidden');
  });

  test('a row armed while triggers ran draws nothing, even when paused now', () => {
    expect(schedulingPauseNotice({ triggers: [armed(SEEN_RUNNING)], live: LIVE_PAUSED, rows }).kind).toBe('hidden');
  });

  test('resumed anywhere, live state still loading or failed: nothing', () => {
    expect(schedulingPauseNotice({ triggers: [armed(PAUSED)], live: LIVE_RUNNING, rows }).kind).toBe('hidden');
    expect(schedulingPauseNotice({ triggers: [armed(PAUSED)], live: undefined, rows }).kind).toBe('hidden');
  });

  test('the rows still loading or failed: nothing, so a row exempted earlier never flashes its buttons', () => {
    expect(schedulingPauseNotice({ triggers: [armed(PAUSED)], live: LIVE_PAUSED, rows: undefined }).kind).toBe('hidden');
  });

  test('a row removed since the call: nothing', () => {
    expect(schedulingPauseNotice({ triggers: [armed(PAUSED)], live: LIVE_PAUSED, rows: [] }).kind).toBe('hidden');
  });

  test('exempt on the stored row, or exempted in this view: the quiet line', () => {
    expect(schedulingPauseNotice({ triggers: [armed(PAUSED)], live: LIVE_PAUSED, rows: [schedule('reminder.0123456789ab', { pause_exempt: true })] }).kind).toBe('exempt');
    expect(schedulingPauseNotice({ triggers: [armed(PAUSED)], live: LIVE_PAUSED, rows, exemptIds: new Set(['reminder.0123456789ab']) }).kind).toBe('exempt');
  });

  test('two rows, one exempt: only the other waits', () => {
    const a = armed(PAUSED, 'reminder.aaaaaaaaaaaa');
    const b = armed(PAUSED, 'reminder.bbbbbbbbbbbb');
    const notice = schedulingPauseNotice({ triggers: [a, b], live: LIVE_PAUSED, rows: [schedule(a.id, { pause_exempt: true }), schedule(b.id)] });
    expect(notice.kind === 'paused' && notice.pending).toEqual([b]);
  });

  test('a webhook or event row cannot run while paused: no "Run just this one", Resume stays', () => {
    const hook = armed(PAUSED, 'trigger.0123456789ab', 'runtime');
    const notice = schedulingPauseNotice({ triggers: [hook], live: LIVE_PAUSED, rows: [{ id: hook.id, source: { type: 'webhook' } }] });
    expect(notice.kind === 'paused' && [notice.canResume, notice.canExempt]).toEqual([true, false]);
    const mixed = schedulingPauseNotice({
      triggers: [armed(PAUSED), hook],
      live: LIVE_PAUSED,
      rows: [schedule('reminder.0123456789ab'), { id: hook.id, source: { type: 'event' } }],
    });
    expect(mixed.kind === 'paused' && mixed.canExempt).toBe(false);
  });

  test('a row paused by itself or auto-paused fires on no switch: no "Run just this one", Resume stays', () => {
    for (const extra of [{ enabled: false }, { auto_paused: true }, { enabled: undefined }] as Partial<SchedulingPauseNoticeRow>[]) {
      const notice = schedulingPauseNotice({ triggers: [armed(PAUSED)], live: LIVE_PAUSED, rows: [schedule('reminder.0123456789ab', extra)] });
      expect(notice.kind === 'paused' && [notice.canResume, notice.canExempt]).toEqual([true, false]);
    }
  });

  describe('rights decide the buttons', () => {
    const notice = (live: WorkspaceSchedulingState) => schedulingPauseNotice({ triggers: [armed(PAUSED)], live, rows });

    test('no rights: neither button', () => {
      const n = notice({ ...LIVE_PAUSED, can_resume_account: false, can_resume_project: false, can_exempt: false });
      expect(n.kind === 'paused' && [n.canResume, n.canExempt]).toEqual([false, false]);
    });

    test('exempt right only: "Run just this one" only', () => {
      const n = notice({ ...LIVE_PAUSED, can_resume_account: false, can_exempt: true });
      expect(n.kind === 'paused' && [n.canResume, n.canExempt]).toEqual([false, true]);
    });

    test('both switches on: resume needs the right for each, and turns off both', () => {
      const both = { ...LIVE_PAUSED, project_paused: true };
      const partial = notice({ ...both, can_resume_project: false });
      expect(partial.kind === 'paused' && partial.canResume).toBe(false);
      const full = notice(both);
      expect(full.kind === 'paused' && full.resume).toEqual({ account: true, project: true });
      expect(full.kind === 'paused' && full.canResume).toBe(true);
    });

    test('project switch only: the account right is not needed', () => {
      const n = notice({ ...LIVE_PAUSED, account_paused: false, project_paused: true, can_resume_account: false });
      expect(n.kind === 'paused' && n.canResume).toBe(true);
      expect(n.kind === 'paused' && n.resume).toEqual({ account: false, project: true });
    });
  });
});
