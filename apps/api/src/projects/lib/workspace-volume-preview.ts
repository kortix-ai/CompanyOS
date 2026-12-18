import type { Context } from 'hono';
import { signChannelState, verifyChannelState } from '../../channels/core/signed-state';
import { actorOf } from '../../iam/actor';
import { authSessionLive } from '../../shared/jwt-liveness';
import { isUuid } from '../../shared/validate';
import { authorizeProjectAccess, loadProjectRow, readableSession } from './access';
import { readWorkspaceFile } from './workspace-volume-files';

const TTL_MS = 15 * 60_000;

export const WORKSPACE_PREVIEW_PREFIX = '/v1/workspace-preview';
export const WORKSPACE_PREVIEW_COOKIE = '__kortix_workspace_preview';
export const WORKSPACE_PREVIEW_MAX_AGE = TTL_MS / 1000;

export function workspacePreviewPath(path: string): string | null {
  if (!path || path.length > 2048 || /[\\\u0000-\u001f]/.test(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  return path;
}

export function mintWorkspacePreview(input: {
  projectId: string;
  sessionId: string;
  userId: string;
  authSessionId: string;
  mfaAal: string | undefined;
  sessionIat: number | undefined;
  path: string;
}) {
  const nonce = crypto.randomUUID();
  const prefix = `${WORKSPACE_PREVIEW_PREFIX}/${input.projectId}/${input.sessionId}/${nonce}`;
  const path = `${prefix}/${input.path.split('/').map(encodeURIComponent).join('/')}`;
  const ticket = signChannelState('workspace-preview', {
    projectId: input.projectId, sessionId: input.sessionId, scope: nonce,
    userId: input.userId, authSessionId: input.authSessionId, mfaAal: input.mfaAal, sessionIat: input.sessionIat,
  }, TTL_MS);
  return { path, ticket, prefix };
}

export async function readWorkspacePreview(c: Context, input: {
  projectId: string;
  sessionId: string;
  scope: string;
  ticket: string | undefined;
  path: string;
  range: string | undefined;
  requestedAt: number;
}): Promise<{ status: 401 | 404 } | { response: Response }> {
  const claim = verifyChannelState('workspace-preview', input.ticket);
  if (!claim || claim.projectId !== input.projectId || claim.sessionId !== input.sessionId || claim.scope !== input.scope ||
    !isUuid(claim.userId) || !isUuid(claim.authSessionId) || !(await authSessionLive(claim.userId, claim.authSessionId))) return { status: 401 } as const;
  const row = await loadProjectRow(input.projectId);
  if (!row) return { status: 404 } as const;
  // A valid navigation cookie acts as its browser session, not as a PAT or a
  // public share. Keep the account session policy (idle timeout, forced logout)
  // and normal project/session visibility on every asset read.
  c.set('authType', 'supabase');
  c.set('userId', claim.userId);
  c.set('sessionId', claim.authSessionId);
  if (typeof claim.sessionIat === 'number') c.set('sessionIat', claim.sessionIat);
  if (typeof claim.mfaAal === 'string') c.set('mfaAal', claim.mfaAal);
  const loaded = await authorizeProjectAccess({
    userId: claim.userId, projectId: input.projectId, row, action: 'read', isServiceAccount: false,
    actor: await actorOf(c, row.accountId),
  });
  const session = await readableSession(loaded, input.sessionId, null);
  if (!session) return { status: 404 } as const;
  return { response: (await readWorkspaceFile(input.sessionId, session.row.metadata, `/workspace/${input.path}`, input.requestedAt, input.range)).response };
}
