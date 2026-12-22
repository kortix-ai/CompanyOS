import { PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';

export const WIKI_FOLDER = `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}`;
export const AGENT_MEMORY_FOLDER = `${WIKI_FOLDER}/agents`;

export function isMemoryShortcut(path: string, personal: string | null): boolean {
  return path === WIKI_FOLDER || path === AGENT_MEMORY_FOLDER || (!!personal && path === `${personal}/Memory`);
}
