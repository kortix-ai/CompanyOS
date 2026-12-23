import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/** What a tab of the Agent page's right panel can show. */
export type PanelTabId = 'review' | 'artifacts' | 'tasks' | 'files' | 'browser' | 'terminal';

export const PANEL_TABS: readonly PanelTabId[] = ['review', 'artifacts', 'tasks', 'files', 'browser', 'terminal'];
/** The tabs a person starts with; "+" adds the rest. */
const START_TABS: readonly PanelTabId[] = ['review', 'artifacts', 'tasks'];

interface PanelTabsState {
  tabs: readonly PanelTabId[];
  active: PanelTabId;
}

/** `tab` shown, and added at the end when it is not open yet (pure). */
export function withTab(state: PanelTabsState, tab: PanelTabId): PanelTabsState {
  return { tabs: state.tabs.includes(tab) ? state.tabs : [...state.tabs, tab], active: tab };
}

/** `tab` closed (pure). The tab after it, else the one before, takes its place. The last tab stays. */
export function withoutTab(state: PanelTabsState, tab: PanelTabId): PanelTabsState {
  const at = state.tabs.indexOf(tab);
  if (at < 0 || state.tabs.length === 1) return state;
  const tabs = state.tabs.filter((kept) => kept !== tab);
  return { tabs, active: state.active === tab ? (tabs[at] ?? tabs[at - 1]!) : state.active };
}

/** The panel's tabs: one arrangement for this browser, the same beside every Agent. */
export const useBotPanelTabs = create<PanelTabsState>()(
  persist((): PanelTabsState => ({ tabs: START_TABS, active: 'review' }), {
    name: 'kortix:agent-panel-tabs:v1',
    // A stored tab this version does not know is dropped.
    merge: (stored, current) => {
      const saved = stored as Partial<PanelTabsState> | undefined;
      const tabs = (Array.isArray(saved?.tabs) ? saved.tabs : []).filter((tab, at, all) => PANEL_TABS.includes(tab) && all.indexOf(tab) === at);
      if (tabs.length === 0) return current;
      return { tabs, active: saved?.active && tabs.includes(saved.active) ? saved.active : tabs[0]! };
    },
  }),
);

export const openPanelTab = (tab: PanelTabId) => useBotPanelTabs.setState((state) => withTab(state, tab));
export const closePanelTab = (tab: PanelTabId) => useBotPanelTabs.setState((state) => withoutTab(state, tab));
