'use client';

import type { SessionLogTurn } from '@kortix/sdk';
import { useRuntimeSessionTodo } from '@kortix/sdk/react';
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';

import { parseTodos, type TodoItem } from '../tool/shared/todo-helpers';
import { chatPlanAnchorId, PLAN_TOOL } from './plan-anchor';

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

/** The plan of a session, read from its own log. Empty: it wrote none. Pure. */
export function planOfTurns(turns: readonly Pick<SessionLogTurn, 'blocks'>[]): TodoItem[] {
  return writtenPlan(turns)?.plan ?? [];
}

const OVER = new Set(['completed', 'cancelled']);
/** The turn ended on words: the agent gave its answer, so what comes next is another ask. */
const answered = (turn: Pick<SessionLogTurn, 'blocks'>) => {
  const last = turn.blocks.findLast((block) => block.type !== 'reasoning');
  return last?.type === 'text' && last.text.trim() !== '';
};

/**
 * The turn the plan is drawn under, or null while another surface draws it
 * (`chatPlanAnchorId`). A plan stays with the turn that wrote it, so a new
 * prompt starts with no steps until the agent writes some. Only a plan still
 * open when a message cut in (the turn gave no answer) moves on with the work.
 * Pure.
 */
export function planAnchorOf(turns: readonly Pick<SessionLogTurn, 'id' | 'plan' | 'blocks'>[], chatOwnsPlan: boolean): string | null {
  const written = chatOwnsPlan ? writtenPlan(turns) : null;
  if (!written) return chatPlanAnchorId(turns, chatOwnsPlan);
  let at = written.turn;
  if (written.plan.some((step) => !OVER.has(step.status))) while (at < turns.length - 1 && !answered(turns[at]!)) at += 1;
  return turns[at]!.id;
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
