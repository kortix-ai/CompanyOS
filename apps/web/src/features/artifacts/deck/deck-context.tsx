'use client';

import { createContext, useContext } from 'react';
import { useStore } from 'zustand';

import type { DeckActions, DeckState, DeckStore } from './deck-store';

const DeckStoreContext = createContext<DeckStore | null>(null);

export const DeckStoreProvider = DeckStoreContext.Provider;

/** The store of the deck editor this component renders in. */
export function useDeckStore(): DeckStore {
  const store = useContext(DeckStoreContext);
  if (!store) throw new Error('useDeckStore outside DeckStoreProvider');
  return store;
}

/** Read a slice of the deck editor's state; re-renders when the slice changes. */
export function useDeck<T>(selector: (state: DeckState & DeckActions) => T): T {
  return useStore(useDeckStore(), selector);
}

/** Save now (⌘S): the editor's saver. A deck without one (read-only) gives null. */
export const DeckSaveContext = createContext<(() => void) | null>(null);
