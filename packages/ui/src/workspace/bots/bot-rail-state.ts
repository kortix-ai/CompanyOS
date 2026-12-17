'use client';

import { useSyncExternalStore } from 'react';

/** The two views of the Agents panel beside the rail: the Agents, or their sessions. */
export type BotRailTab = 'agents' | 'sessions';

// One tab per browser tab, shared by the panel's title row (the triggers) and its body.
let tab: BotRailTab = 'agents';
const tabListeners = new Set<() => void>();

export function setBotRailTab(next: BotRailTab) {
  if (next === tab) return;
  tab = next;
  for (const listener of tabListeners) listener();
}

function subscribeTab(listener: () => void) {
  tabListeners.add(listener);
  return () => void tabListeners.delete(listener);
}

export function useBotRailTab(): BotRailTab {
  return useSyncExternalStore(
    subscribeTab,
    () => tab,
    () => 'agents' as const,
  );
}

/**
 * Whose sessions the Sessions view lists. A choice holds while the same Agent
 * page stays open (`forBot`); on another page the view follows that page again.
 */
let sessionsAgent: { forBot: string | null; agent: string | null } | null = null;
const agentListeners = new Set<() => void>();

/** `agent`: one Agent's id, or null for every Agent. `openBotId`: the Agent page open now. */
export function setBotRailSessionsAgent(agent: string | null, openBotId: string | null) {
  sessionsAgent = { forBot: openBotId, agent };
  for (const listener of agentListeners) listener();
}

function subscribeAgent(listener: () => void) {
  agentListeners.add(listener);
  return () => void agentListeners.delete(listener);
}

/** The Agent whose sessions list: the person's choice, else the open Agent; null lists every Agent's. */
export function useBotRailSessionsAgent(openBotId: string | null): string | null {
  const chosen = useSyncExternalStore(
    subscribeAgent,
    () => sessionsAgent,
    () => null,
  );
  return chosen && chosen.forBot === openBotId ? chosen.agent : openBotId;
}

/** Whose sessions the Sessions view lists by starter: everyone's, or only the viewer's own. */
let sessionsOwnOnly = false;
const ownListeners = new Set<() => void>();

export function setBotRailSessionsOwnOnly(next: boolean) {
  if (next === sessionsOwnOnly) return;
  sessionsOwnOnly = next;
  for (const listener of ownListeners) listener();
}

function subscribeOwn(listener: () => void) {
  ownListeners.add(listener);
  return () => void ownListeners.delete(listener);
}

export function useBotRailSessionsOwnOnly(): boolean {
  return useSyncExternalStore(
    subscribeOwn,
    () => sessionsOwnOnly,
    () => false,
  );
}

/** The Agents a person took out of the panel's list, per workspace; kept in localStorage. */
const HIDDEN_KEY = 'kortix:rail-agents-hidden:v1';
const NONE: readonly string[] = [];
let hidden: Record<string, readonly string[]> | null = null;
const hiddenListeners = new Set<() => void>();

function readHidden(): Record<string, readonly string[]> {
  if (hidden) return hidden;
  hidden = {};
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(HIDDEN_KEY) ?? 'null') as unknown;
    if (raw && typeof raw === 'object') {
      for (const [projectId, ids] of Object.entries(raw as Record<string, unknown>)) {
        if (Array.isArray(ids)) hidden[projectId] = ids.filter((id): id is string => typeof id === 'string');
      }
    }
  } catch {
    // Unreadable storage: every Agent shows.
  }
  return hidden;
}

/** Show or hide one Agent in the panel's list. */
export function setBotRailAgentShown(projectId: string, botId: string, shown: boolean) {
  const current = readHidden()[projectId] ?? NONE;
  const next = shown ? current.filter((id) => id !== botId) : current.includes(botId) ? current : [...current, botId];
  hidden = { ...readHidden(), [projectId]: next };
  try {
    globalThis.localStorage?.setItem(HIDDEN_KEY, JSON.stringify(hidden));
  } catch {
    // Storage full or blocked: the choice still applies until reload.
  }
  for (const listener of hiddenListeners) listener();
}

function subscribeHidden(listener: () => void) {
  hiddenListeners.add(listener);
  return () => void hiddenListeners.delete(listener);
}

/** The ids of the Agents hidden from the panel's list in this workspace. */
export function useBotRailHiddenAgents(projectId: string): readonly string[] {
  return useSyncExternalStore(
    subscribeHidden,
    () => readHidden()[projectId] ?? NONE,
    () => NONE,
  );
}
