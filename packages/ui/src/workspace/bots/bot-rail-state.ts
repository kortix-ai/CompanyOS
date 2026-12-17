'use client';

import { useSyncExternalStore } from 'react';

import type { AgentEditorRow } from '../../customize/agents/agent-tabs';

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

type SettingsListener = (botId: string, row: AgentEditorRow) => void;
const settingsListeners = new Set<SettingsListener>();

/** Open an Agent's settings dialog on `row` from outside its page (the panel's settings rows). */
export function openBotSettings(botId: string, row: AgentEditorRow) {
  for (const listener of settingsListeners) listener(botId, row);
}

/** The Agent page listens here; it opens its own settings dialog. */
export function onBotSettingsRequest(listener: SettingsListener): () => void {
  settingsListeners.add(listener);
  return () => void settingsListeners.delete(listener);
}
