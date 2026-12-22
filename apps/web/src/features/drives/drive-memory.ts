import { useFeatureFlag } from '@kortix/sdk/react';
import { PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';

export const WIKI_FOLDER = `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}`;
export const AGENT_MEMORY_FOLDER = `${WIKI_FOLDER}/agents`;

// Files replaces the legacy workspace Memory page even before the v2 stores are enabled.
export function useFilesMemory(projectId: string | null | undefined) {
  const configVolume = useFeatureFlag(projectId, 'config_volume').enabled;
  const v2 = useFeatureFlag(projectId, 'memory_v2').enabled;
  return { enabled: configVolume || v2, v2 };
}

export function isMemoryShortcut(path: string, personal: string | null, v2: boolean): boolean {
  return path === WIKI_FOLDER || (v2 && path === AGENT_MEMORY_FOLDER) || (!!personal && path === `${personal}/Memory`);
}

/** Keep Markdown and the legacy layer's other text pages editable in Files. */
export function isMemoryTextPage(path: string, personal: string | null): boolean {
  return /\.(?:md|markdown|txt)$/i.test(path) && (path.startsWith(`${WIKI_FOLDER}/`) || (!!personal && path.startsWith(`${personal}/Memory/`)));
}
