import { onKortix } from '../../markdown/session-link';
import { drivePathFromParam } from './drive-path-param';

const DRIVE_PAGE = /^(?:\/(?:en|de|es|fr|it|ja|pt|sr|zh))?\/(?:workspaces|projects)\/([0-9a-f-]{36})\/drive\/?$/i;

export type DriveLink = { kind: 'file' | 'folder'; /** A Drive path (`/Company/plan.pdf`); `/`: all files. */ path: string };

/**
 * The Drive file or folder a link of this workspace names (`driveFileHref`, `driveFolderHref`, or an address
 * copied from the Drive page), or null: another page or site, or a view of Drive beside its files. `personal` is
 * `Drive.personalFolder`; a `~` link with none known is null (pure).
 */
export function driveLinkOf(href: string, projectId: string, personal: string | null): DriveLink | null {
  let url: URL;
  try {
    url = new URL(href, 'https://kortix.com');
  } catch {
    return null;
  }
  const match = onKortix(href, url) ? DRIVE_PAGE.exec(url.pathname) : null;
  if (match?.[1]!.toLowerCase() !== projectId.toLowerCase()) return null;
  for (const name of url.searchParams.keys()) if (name !== 'path' && name !== 'file') return null;
  const param = url.searchParams.get('path');
  if (!personal && /^~(\/|$)/.test(param?.trim() ?? '')) return null;
  const parts = drivePathFromParam(param, personal).split('/').filter(Boolean);
  const file = url.searchParams.get('file');
  if (file?.includes('/') || [...parts, file].some((part) => part === '.' || part === '..')) return null;
  return file ? { kind: 'file', path: `/${[...parts, file].join('/')}` } : { kind: 'folder', path: `/${parts.join('/')}` };
}
