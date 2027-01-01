import { describe, expect, test } from 'bun:test';
import type { SessionLogBlock, SessionLogTurn } from '@kortix/sdk';

import { planAnchorOf, planOfTurns } from './session-plan';

const call = (steps: unknown, extra: object = {}) => ({ type: 'tool_call', id: 'b', call_id: 'c', name: 'update_plan', kind: 'other', input: { steps }, status: 'complete', ...extra }) as unknown as SessionLogBlock;
const turn = (...blocks: SessionLogBlock[]) => named('t', {}, ...blocks);
const named = (id: string, over: Partial<SessionLogTurn>, ...blocks: SessionLogBlock[]) =>
  ({ id, user: { id, role: 'user', blocks: [] }, plan: false, queued: false, internal: false, continues: null, status: 'complete', blocks, ...over }) as unknown as SessionLogTurn;
const read = { title: 'Read the brief', status: 'completed' };
const write = { title: 'Write it', status: 'in_progress' };

test('the last plan call holds the plan, also when a later turn wrote none', () => {
  const plan = planOfTurns([turn(call([{ ...read, status: 'in_progress' }]), call([read, write])), turn()]);
  expect(plan.map((step) => [step.content, step.status])).toEqual([['Read the brief', 'completed'], ['Write it', 'in_progress']]);
});

test('a refused call, and one whose arguments still stream in, leave the plan before it', () => {
  for (const later of [call([write], { status: 'error' }), call([write], { result: { content: [], is_error: true } }), call(undefined, { status: 'pending' }), call([{}], { status: 'pending' })])
    expect(planOfTurns([turn(call([read]), later)]).map((step) => step.content)).toEqual(['Read the brief']);
  expect(planOfTurns([turn(call([write], { name: 'read' }))])).toEqual([]);
});

describe('a new prompt', () => {
  const words = { type: 'text', id: 't', text: 'Both are done.' } as unknown as SessionLogBlock;
  const shown = (...turns: SessionLogTurn[]) => [planAnchorOf(turns, true), planOfTurns(turns).map((step) => step.content)];
  const nothing = [null, []];

  test('drops the steps before it, done or left open, until the agent writes new ones', () => {
    expect(shown(named('first', {}, call([read]), words))).toEqual(['first', ['Read the brief']]);
    expect(shown(named('first', {}, call([read]), words), named('second', { status: 'pending' }))).toEqual(nothing);
    expect(shown(named('first', {}, call([read])), named('second', {}))).toEqual(nothing);
    expect(shown(named('first', {}, call([read, write]), words), named('second', {}, words))).toEqual(nothing);
    expect(shown(named('first', {}, call([read]), words), named('second', {}, call([write])))).toEqual(['second', ['Write the page']]);
  });

  test('after a stop or an error drops them too', () => {
    for (const status of ['aborted', 'error', 'interrupted'] as const)
      expect(shown(named('first', { status }, call([read, write])), named('second', {}))).toEqual(nothing);
  });

  test('that steers the work in progress keeps its open steps; one still queued changes nothing', () => {
    const cut = named('first', {}, call([read, write]));
    expect(shown(cut, named('steer', {}))).toEqual(['steer', ['Read the brief', 'Write the page']]);
    expect(shown(cut, named('steer', {}, words), named('third', {}))).toEqual(nothing);
    expect(shown(named('first', { status: 'streaming' }, call([read, write])), named('later', { queued: true }))[0]).toBe('first');
  });

  test('is not a turn the harness goes on with by itself', () => {
    expect(shown(named('first', {}, call([read]), words), named('auto', { internal: true }))[0]).toBe('first');
  });
});

test('no plan in the log falls back to the turn the SDK names; another surface draws it: none', () => {
  expect(planAnchorOf([named('first', {}), named('second', { plan: true })], true)).toBe('second');
  expect(planAnchorOf([named('first', {}, call([read]))], false)).toBeNull();
});
