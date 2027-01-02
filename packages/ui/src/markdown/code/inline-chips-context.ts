'use client';

import { createContext, type ReactNode } from 'react';

/** Inline code drawn as a chip, by its exact text: a person's message names its files with `@`. Empty elsewhere: code stays code. */
export const InlineChipsContext = createContext<ReadonlyMap<string, ReactNode> | null>(null);
