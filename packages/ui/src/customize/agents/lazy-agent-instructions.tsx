'use client';

import { lazyClient } from '../../lib/lazy-client';

export const AgentInstructions = lazyClient(() => import('./agent-instructions').then((m) => m.AgentInstructions));
