'use client';

import { createContext, type ReactNode, useContext } from 'react';

const InPanelTabContext = createContext(false);

/** Around a viewer in a tabbed panel: the tab strip owns close, full screen and the sidebar's way back, so the viewer draws none of them. `inTab={false}`: a window opened from the tab, which has its own close. */
export function InPanelTabProvider({ children, inTab = true }: { children: ReactNode; inTab?: boolean }) {
  return <InPanelTabContext.Provider value={inTab}>{children}</InPanelTabContext.Provider>;
}

export const useInPanelTab = (): boolean => useContext(InPanelTabContext);
