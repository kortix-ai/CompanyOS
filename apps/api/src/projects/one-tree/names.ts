/** How the versions of a switch to one tree are signed, and the two memory folders. */
import { workspaceFolderOf } from '../../drives/project-folder';

export const MOVE_AUTHOR = { kind: 'system', id: 'one-tree', label: 'Kortix' } as const;
export const MOVE_MESSAGE = 'Move the project folder onto the config volume';
export const MOVE_UNDONE_MESSAGE = `${MOVE_MESSAGE}: taken back`;

export const memoryFolder = { from: workspaceFolderOf({ oneTree: false }).memory, to: workspaceFolderOf({ oneTree: true }).dir } as const;
