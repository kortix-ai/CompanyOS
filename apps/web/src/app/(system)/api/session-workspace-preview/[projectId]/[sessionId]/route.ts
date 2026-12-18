import { forwardKortixRequest } from '@kortix/sdk/server';
import type { NextRequest } from 'next/server';
import { getEnv } from '@/lib/env-config';
import { KORTIX_SUPABASE_AUTH_COOKIE } from '@/lib/supabase/constants';
import { readUnverifiedSession } from '@/lib/supabase/session-cookie';

const PRIVATE = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

type Params = { projectId: string; sessionId: string };

/** Mint through the API under the current login. The web origin sets the
 * path-bound HttpOnly cookie; neither the address nor its JSON contains it. */
export async function POST(request: NextRequest, { params }: { params: Promise<Params> }) {
  if (request.headers.get('sec-fetch-site') !== 'same-origin')
    return new Response(null, { status: 403, headers: PRIVATE });
  const { projectId, sessionId } = await params;
  if (!UUID.test(projectId) || !UUID.test(sessionId)) return new Response(null, { status: 404, headers: PRIVATE });
  const path = request.nextUrl.searchParams.get('path');
  if (!path || path.length > 2048) return new Response(null, { status: 400, headers: PRIVATE });
  const session = readUnverifiedSession(request.cookies.getAll(), KORTIX_SUPABASE_AUTH_COOKIE);
  if (typeof session?.access_token !== 'string' || !session.access_token)
    return new Response(null, { status: 401, headers: PRIVATE });

  const base = getEnv().BACKEND_URL.replace(/\/$/, '');
  const responseHeaders = new Headers(PRIVATE);
  const upstream = await forwardKortixRequest({
    request: new Request(request.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }), signal: request.signal }),
    upstreamUrl: `${base}/workspaces/${projectId}/sessions/${sessionId}/workspace-volume/preview`,
    token: session.access_token,
    fetch: async (url, init) => {
      const response = await fetch(url, { ...init, cache: 'no-store', redirect: 'error' });
      if (response.ok) {
        for (const cookie of response.headers.getSetCookie()) {
          if (cookie.startsWith('__kortix_workspace_preview=')) responseHeaders.append('Set-Cookie', cookie);
        }
      }
      return response;
    },
  });
  responseHeaders.set('Content-Type', 'application/json');
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
