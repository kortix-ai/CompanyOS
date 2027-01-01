import { describe, expect, test } from 'bun:test';
import type { SessionLogBlock, SessionLogTurn } from '@kortix/sdk';

import { planAnchorOf, planOfTurns } from './session-plan';

const call = (steps: unknown, extra: object = {}) => ({ type: 'tool_call', id: 'b', call_id: 'c', name: 'update_plan', kind: 'other', input: { steps }, status: 'complete', ...extra }) as unknown as SessionLogBlock;
const turn = (...blocks: SessionLogBlock[]) => ({ blocks }) as Pick<SessionLogTurn, 'blocks'>;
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

describe('planAnchorOf', () => {
  const words = { type: 'text', id: 't', text: 'Both are done.' } as unknown as SessionLogBlock;
  const named = (id: string, ...blocks: SessionLogBlock[]) => ({ id, plan: false, blocks }) as Pick<SessionLogTurn, 'id' | 'plan' | 'blocks'>;
  const last = (id: string, ...blocks: SessionLogBlock[]) => ({ ...named(id, ...blocks), plan: true });

  test('a finished plan stays with the turn that wrote it: a new prompt starts with no steps', () => {
    expect(planAnchorOf([named('first', call([read]), words), last('second')], true)).toBe('first');
    expect(planAnchorOf([named('first', call([read])), last('second')], true)).toBe('first');
  });

  test('a step left open does not follow the answer into the next prompt', () => {
    expect(planAnchorOf([named('first', call([read, write]), words), last('second')], true)).toBe('first');
  });

  test('an open plan goes on under a message that cut into its work, and stays where that work was answered', () => {
    const cut = named('first', call([read, write]));
    expect(planAnchorOf([cut, last('steer')], true)).toBe('steer');
    expect(planAnchorOf([cut, named('steer', words), last('third')], true)).toBe('steer');
  });

  test('the newest plan moves the steps to its own turn', () => {
    expect(planAnchorOf([named('first', call([read]), words), last('second', call([write]))], true)).toBe('second');
  });

  test('no plan in the log falls back to the turn the SDK names; another surface owns it: none', () => {
    expect(planAnchorOf([named('first'), last('second')], true)).toBe('second');
    expect(planAnchorOf([named('first', call([read])), last('second')], false)).toBeNull();
  });
});
