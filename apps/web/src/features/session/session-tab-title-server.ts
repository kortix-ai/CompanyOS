import 'server-only';

import { createScopedKortix } from '@kortix/sdk/server';

import { settleWithin } from '@/lib/deadline';
import { getServerPublicEnv } from '@/lib/public-env-server';
import { createClient } from '@/lib/supabase/server';
import { agentTabTitle, sessionTabTitle, sessionTabTitleFromSession } from '@kortix/ui/session/status/session-tab-title';

/**
 * Resolve the session tab title on the SERVER, for the route's
 * `generateMetadata`.
 *
 * This is the only durable owner of `document.title` on the session route.
 * A client-side write cannot hold: React re-asserts the metadata-owned
 * `<title>` when it commits, which lands AFTER client effects have run and
 * silently restores the root default (measured: client write at 306ms,
 * overwritten at 324ms). See `session-tab-title-sync.tsx` for the one narrow
 * case a client write is still correct.
 *
 * Everything here soft-fails to the "unavailable" title. `generateMetadata`
 * throwing would fail the whole route render, and a wrong tab title is never
 * worth a broken page.
 */

/**
 * How long the tab is allowed to wait on the API before falling back.
 *
 * Streaming metadata means the tab has NO title until this resolves (Next
 * appends the tag once `generateMetadata` returns — see the framework's
 * generate-metadata.md, "Streaming metadata"). The single-session endpoint
 * measures ~7ms locally, so this budget is a backstop against a stalled API,
 * not an expected cost.
 */
const TITLE_BUDGET_MS = 1_500;

export async function resolveSessionTabTitle(
  projectId: string,
  sessionId: string,
): Promise<string> {
  // `showErrors: false` — a 404 here is a normal outcome (deleted session,
  // wrong project), not something to surface as a toast on the server.
  return sessionTabTitleFromSession(
    await readForTabTitle((kortix) => kortix.session(projectId, sessionId).get({ showErrors: false })),
  );
}

/** The tab title of an Agent's page, `/workspaces/<id>/agent/<slug>`. */
export async function resolveAgentTabTitle(projectId: string, agentSlug: string): Promise<string> {
  const agent = await readForTabTitle((kortix) => kortix.project(projectId).bots.get(agentSlug));
  return agentTabTitle(agent?.name);
}

/** What `read` answers as the signed-in person, or null: signed out, refused, or slower than the budget. */
async function readForTabTitle<T>(
  read: (kortix: ReturnType<typeof createScopedKortix>) => Promise<T>,
): Promise<T | null> {
  try {
    const supabase = await createClient();
    const {
      data: { session: auth },
    } = await supabase.auth.getSession();
    const accessToken = auth?.access_token;
    // Signed out: the route itself redirects to /auth, so there is no session
    // to name. Do not guess.
    if (!accessToken) return null;

    const backendUrl = getServerPublicEnv().BACKEND_URL;
    if (!backendUrl) return null;

    // Scoped, never the process-global client: two users' metadata requests can
    // be in flight at once, and a global token would let one adopt the other's
    // identity. See packages/sdk/src/node/server.ts.
    const kortix = createScopedKortix({ backendUrl, getToken: async () => accessToken });

    return await settleWithin<T | null>(read(kortix), TITLE_BUDGET_MS, () => null);
  } catch {
    return null;
  }
}
