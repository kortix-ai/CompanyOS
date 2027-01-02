'use client';

import { isSessionLogAgentNotice, type SessionLogTurn } from '@kortix/sdk';
import { useRuntimeSessionTodo } from '@kortix/sdk/react';
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';

import { parseTodos, type TodoItem } from '../tool/shared/todo-helpers';
import { chatPlanAnchorId, PLAN_TOOL } from './plan-anchor';

type PlanTurn = Pick<SessionLogTurn, 'id' | 'user' | 'blocks' | 'status' | 'plan' | 'queued' | 'internal' | 'continues'>;

/** The last `update_plan` call that was not refused: its steps, and the turn that made it. Null: the log holds none. Pure. */
function writtenPlan(turns: readonly Pick<SessionLogTurn, 'blocks'>[]): { plan: TodoItem[]; turn: number } | null {
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const blocks = turns[t]!.blocks;
    for (let b = blocks.length - 1; b >= 0; b -= 1) {
      const block = blocks[b]!;
      if (block.type !== 'tool_call' || block.name !== PLAN_TOOL || block.status === 'error' || block.result?.is_error) continue;
      const steps = (block.input as { steps?: unknown } | null)?.steps;
      // Arguments still streaming in are not a plan yet: the one before stays.
      const plan = Array.isArray(steps) ? parseTodos(steps.map((step) => ({ content: (step as { title?: unknown } | null)?.title, status: (step as { status?: unknown } | null)?.status }))) : [];
      if (plan.length > 0) return { plan, turn: t };
    }
  }
  return null;
}

const OVER = new Set(['completed', 'cancelled']);
/** No person wrote this turn's prompt: the harness went on by itself, or an agent reported back. */
const goesOn = (turn: PlanTurn) => turn.internal || !!turn.continues || isSessionLogAgentNotice(turn.user);
/** A prompt after this turn steers its work: the turn ended between two steps, with no answer, no stop and no error. */
const cutInto = (turn: PlanTurn) => {
  const last = turn.blocks.findLast((block) => block.type !== 'reasoning');
  return (turn.status === 'complete' || turn.status === 'streaming') && !(last?.type === 'text' && last.text.trim() !== '');
};

/**
 * The plan in use, and the turn it is drawn under. A new prompt drops the plan
 * before it: no steps show until the agent writes some for that prompt. An open
 * plan goes on when the prompt only cut into its work. A queued prompt changes
 * nothing yet. Null: no plan is in use. Pure.
 */
function planInUse(turns: readonly PlanTurn[]): { plan: TodoItem[]; turn: number } | null {
  const written = writtenPlan(turns);
  if (!written) return null;
  const open = written.plan.some((step) => !OVER.has(step.status));
  let at = written.turn;
  for (let t = at + 1; t < turns.length && !turns[t]!.queued; t += 1) {
    if (!goesOn(turns[t]!) && !(open && cutInto(turns[t - 1]!))) return null;
    if (open) at = t;
  }
  return { plan: written.plan, turn: at };
}

/** The plan of a session, read from its own log. Empty: none is in use. Pure. */
export function planOfTurns(turns: readonly PlanTurn[]): TodoItem[] {
  return planInUse(turns)?.plan ?? [];
}

/** The turn the plan is drawn under, or null: no plan is in use, or another surface draws it (`chatPlanAnchorId`). Pure. */
export function planAnchorOf(turns: readonly PlanTurn[], chatOwnsPlan: boolean): string | null {
  if (!chatOwnsPlan || !writtenPlan(turns)) return chatPlanAnchorId(turns, chatOwnsPlan);
  const used = planInUse(turns);
  return used && turns[used.turn]!.id;
}

const NONE: TodoItem[] = [];
const same = (a: readonly TodoItem[], b: readonly TodoItem[]) =>
  a.length === b.length && a.every((step, i) => step.content === b[i]!.content && step.status === b[i]!.status);

/** The plan the open transcript holds, by runtime session id: the panel's card reads it without the log. */
const usePlans = create<Record<string, TodoItem[]>>(() => ({}));

/** The transcript says which plan its log holds. */
export function usePublishSessionPlan(sessionId: string, turns: readonly SessionLogTurn[]) {
  const plan = useMemo(() => planOfTurns(turns), [turns]);
  useEffect(() => {
    if (sessionId && !same(usePlans.getState()[sessionId] ?? NONE, plan)) usePlans.setState({ [sessionId]: plan });
  }, [sessionId, plan]);
}

/** A session's plan: the one in its log, else the todo list of a session an older runtime wrote. */
export function useSessionPlan(sessionId: string): TodoItem[] {
  const { data } = useRuntimeSessionTodo(sessionId);
  const written = usePlans((state) => state[sessionId] ?? NONE);
  return useMemo(() => (written.length > 0 ? written : parseTodos(data)), [written, data]);
}
