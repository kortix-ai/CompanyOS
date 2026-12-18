import { getCookie } from 'hono/cookie';
import { DriveStorageError } from '../../drives/volumes';
import { makeOpenApiApp } from '../../openapi';
import { contentTypeFor } from '../../shared/document-content-type';
import { isUuid } from '../../shared/validate';
import { readWorkspacePreview, WORKSPACE_PREVIEW_COOKIE, WORKSPACE_PREVIEW_PREFIX, workspacePreviewPath } from '../lib/workspace-volume-preview';
import { WorkspaceVolumeFilesError } from '../lib/workspace-volume-files';

export const workspaceVolumePreviewApp = makeOpenApiApp();

const PRIVATE = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const CSP = "sandbox allow-scripts allow-forms allow-popups allow-downloads; object-src 'none'; base-uri 'none'";

export function registerWorkspaceVolumePreviewRoutes(): void {
  workspaceVolumePreviewApp.get('/:projectId/:sessionId/:scope/*', async (c) => {
    const requestedAt = performance.now();
    const { projectId, sessionId, scope } = c.req.param();
    if (!isUuid(projectId) || !isUuid(sessionId) || !isUuid(scope)) return new Response(null, { status: 404, headers: PRIVATE });
    const prefix = `${WORKSPACE_PREVIEW_PREFIX}/${projectId}/${sessionId}/${scope}/`;
    const pathname = new URL(c.req.url).pathname;
    if (!pathname.startsWith(prefix)) return new Response(null, { status: 404, headers: PRIVATE });
    const raw = pathname.slice(prefix.length).split('/');
    let path: string | null;
    try {
      // Reject a percent-encoded separator rather than normalizing it to another path.
      if (raw.some((part) => /%2f/i.test(part))) return new Response(null, { status: 404, headers: PRIVATE });
      path = workspacePreviewPath(raw.map(decodeURIComponent).join('/'));
    } catch { path = null; }
    if (!path) return new Response(null, { status: 404, headers: PRIVATE });
    try {
      const result = await readWorkspacePreview(c, {
        projectId, sessionId, scope, path, requestedAt,
        ticket: getCookie(c, WORKSPACE_PREVIEW_COOKIE), range: c.req.header('range'),
      });
      if (!('response' in result)) return new Response(null, { status: result.status, headers: PRIVATE });
      const { response } = result;
      const headers = new Headers({ ...PRIVATE, 'Content-Security-Policy': CSP, 'Content-Type': contentTypeFor(path) });
      for (const name of ['accept-ranges', 'content-length', 'content-range', 'etag']) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      if (error instanceof WorkspaceVolumeFilesError || error instanceof DriveStorageError) {
        return new Response(null, { status: error.status, headers: PRIVATE });
      }
      throw error;
    }
  });
}
