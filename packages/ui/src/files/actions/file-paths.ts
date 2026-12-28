import { uiRoutes } from '../../lib/routes';

const WORKSPACE = '/workspace/';

/** The full path in the agent's computer: `/workspace/out/q3.pdf`. A Drive path is already full. Pure. */
export function absoluteFilePath(path: string): string {
  const trimmed = path.trim().replace(/^\.\//, '');
  if (trimmed.startsWith('/')) return trimmed;
  return trimmed.startsWith('workspace/') || trimmed.startsWith('drives/') ? `/${trimmed}` : `${WORKSPACE}${trimmed}`;
}

/** The path from the top folder that holds the file: the workspace (`out/q3.pdf`) or its drive (`/drives/agent/Files/q3.pdf` is `Files/q3.pdf`). Null for any other place. Pure. */
export function relativeFilePath(path: string): string | null {
  const full = absoluteFilePath(path);
  return /^\/(?:workspace|drives\/[^/]+)\/(.+)$/.exec(full)?.[1] ?? null;
}

/** The session page's parameter that opens a file beside the chat. */
export const SESSION_FILE_PARAM = 'file';

/** A link that opens the file in the panel of the session that holds it. It grants nothing: the reader signs in. */
export function sessionFileLink(owner: { projectId: string; sessionId: string }, path: string): string {
  const href = uiRoutes().session(owner.projectId, owner.sessionId);
  const query = new URLSearchParams({ [SESSION_FILE_PARAM]: absoluteFilePath(path) });
  return `${href}${href.includes('?') ? '&' : '?'}${query}`;
}

/** What Print can lay out as a page. A PDF, a deck or a sheet prints from its own app. Pure. */
export function printKind(name: string): 'markdown' | 'image' | null {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (extension === 'md' || extension === 'markdown') return 'markdown';
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'].includes(extension) ? 'image' : null;
}
