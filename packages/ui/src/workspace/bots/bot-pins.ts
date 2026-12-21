'use client';

import { useCallback, useMemo, useSyncExternalStore } from 'react';

/**
 * A person's own pins for Agents, kept in this browser per workspace
 * (localStorage), like the rail's page pins (`rail-pins.tsx`):
 *
 * - `top`: the Agents listed first in the Agents panel, in pin order.
 * - `rail`: the Agents shown as their own button on the left icon rail.
 *
 * A private window or cleared site data starts with no pins, as the server render does.
 */
export type BotPinKind = 'top' | 'rail';

type BotPinState = Record<BotPinKind, string[]>;

const EMPTY = '{"top":[],"rail":[]}';
const storageKey = (projectId: string) => `kortix:bot-pins:v1:${projectId}`;

function readRaw(projectId: string): string {
  try {
    return localStorage.getItem(storageKey(projectId)) ?? EMPTY;
  } catch {
    return EMPTY;
  }
}

function parse(raw: string): BotPinState {
  try {
    const value = JSON.parse(raw) as Partial<Record<BotPinKind, unknown>>;
    const ids = (list: unknown) =>
      Array.isArray(list) ? [...new Set(list.filter((id): id is string => typeof id === 'string'))] : [];
    return { top: ids(value.top), rail: ids(value.rail) };
  } catch {
    return { top: [], rail: [] };
  }
}

// replica-local: the pin listeners of this tab; other tabs arrive through the `storage` event.
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function useBotPins(projectId: string): BotPinState & {
  toggle: (kind: BotPinKind, botId: string) => void;
} {
  const raw = useSyncExternalStore(subscribe, () => readRaw(projectId), () => EMPTY);
  const state = useMemo(() => parse(raw), [raw]);
  const toggle = useCallback(
    (kind: BotPinKind, botId: string) => {
      const current = parse(readRaw(projectId));
      const list = current[kind];
      current[kind] = list.includes(botId) ? list.filter((id) => id !== botId) : [...list, botId];
      try {
        localStorage.setItem(storageKey(projectId), JSON.stringify(current));
      } catch {
        // Storage refused (private window): the pin is not kept.
      }
      listeners.forEach((listener) => listener());
    },
    [projectId],
  );
  return { ...state, toggle };
}

/** `items` with the pinned ids first, in pin order; the rest keep their order. Pure. */
export function pinnedFirst<T extends { bot_id: string }>(items: readonly T[], pinned: readonly string[]): T[] {
  if (pinned.length === 0) return [...items];
  const rank = new Map(pinned.map((id, index) => [id, index]));
  const head = items.filter((item) => rank.has(item.bot_id)).sort((a, b) => rank.get(a.bot_id)! - rank.get(b.bot_id)!);
  return [...head, ...items.filter((item) => !rank.has(item.bot_id))];
}
