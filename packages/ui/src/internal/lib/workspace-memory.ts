'use client';

import { useFeatureFlags } from '@kortix/sdk/react';

/**
 * Whether a project offers the workspace memory screen: the `chat` flag (the
 * memory of its channels) or the `config_volume` flag (the API serves the
 * layer `company` from the project folder's `/Project/Memory`). Both off: the
 * screen shows only the gate. Fail-closed while the project row loads.
 */
export function useWorkspaceMemory(projectId: string | null | undefined): {
  enabled: boolean;
  isLoading: boolean;
} {
  const { flags, isLoading } = useFeatureFlags(projectId);
  return { enabled: flags.chat === true || flags.config_volume === true, isLoading };
}
