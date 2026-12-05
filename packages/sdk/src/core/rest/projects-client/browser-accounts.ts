// The Browser connector: websites as connector accounts. Each account is one
// cloud browser profile (on Platinum) that a person signed in to one site: its
// sign-in, its machine, its network country. A person adds one and signs in
// through a live view; agents open it with the `kortix_browser` connector's
// tools. These calls are the person's side. Behind the workspace flag
// `browser_accounts`.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

export type BrowserAccountState = 'connecting' | 'connected' | 'signed_out';

export interface BrowserAccount {
  /** The connector account id (`connector_connections.connection_id`). */
  connection_id: string;
  /** The account name agents pick it by (`--account`), e.g. "LinkedIn (alice@acme)". */
  label: string;
  /** `member`: private to `owner_id`. `project`: a workspace account. */
  owner_type: string;
  owner_id: string | null;
  /** The site, and the page a sign-in starts on. */
  site: { origin: string; host: string; start_url: string };
  /** ISO country of the residential network exit and the browser's place. */
  country: string;
  /** `connecting`: never signed in. `signed_out`: an agent found the sign-in page; reconnect it. */
  state: BrowserAccountState;
  state_reason: string | null;
  /** A browser is open on it: a person signing in (`connect`) or an agent (`agent`). */
  in_use: { by: 'connect' | 'agent'; until: string; holder_is_you: boolean } | null;
  /** What its browsers used: run time (billed as sandbox compute) and residential proxy bytes (billed per GiB). */
  usage: { seconds: number; proxy_bytes: number };
  last_saved_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

/**
 * The sign-in browser for this person: `ready` with its live view (treat
 * `live_url` as a secret), or `starting` while the cloud browser starts (a cold
 * start can take a minute): call {@link signInBrowserAccount} again after
 * `retry_after_ms` to get the same browser.
 */
export type BrowserAccountSignIn =
  | { status: 'ready'; live_url: string; expires_at: string }
  | { status: 'starting'; retry_after_ms: number };

export interface AddBrowserAccountInput {
  /** The sign-in page, e.g. `https://www.example.com/login`. */
  siteUrl: string;
  label?: string;
  /** `me` (default): private. `workspace`: everyone the account is shared with; needs the manage permission. */
  owner?: 'me' | 'workspace';
  country?: string;
}

const base = (projectId: string) => `/workspaces/${projectId}/browser-accounts`;
const one = (projectId: string, connectionId: string) => `${base(projectId)}/${encodeURIComponent(connectionId)}`;

/** The Browser accounts the caller can use or manage, and the countries an account may browse from. */
export async function listBrowserAccounts(projectId: string) {
  return unwrap(await backendApi.get<{ accounts: BrowserAccount[]; countries: string[] }>(base(projectId)));
}

/** Add a Browser account and open its sign-in browser: show the `ready` live view to the person (poll {@link signInBrowserAccount} while `starting`), then call {@link completeBrowserAccountSignIn}. */
export async function addBrowserAccount(projectId: string, input: AddBrowserAccountInput) {
  return unwrap(
    await backendApi.post<{ account: BrowserAccount; connect: BrowserAccountSignIn }>(base(projectId), {
      site_url: input.siteUrl,
      ...(input.label ? { label: input.label } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
      ...(input.country ? { country: input.country } : {}),
    }),
  );
}

/** Reconnect a Browser account: open its sign-in browser on the same profile. Also the call to repeat while it is `starting`. */
export async function signInBrowserAccount(projectId: string, connectionId: string) {
  return unwrap(await backendApi.post<BrowserAccountSignIn>(`${one(projectId, connectionId)}/connect`, {}));
}

/** The person signed in: save it into the profile and close the sign-in browser. */
export async function completeBrowserAccountSignIn(projectId: string, connectionId: string) {
  return unwrap(
    await backendApi.post<{ account: BrowserAccount; saved: { cookie_count: number; origins: string[] } }>(
      `${one(projectId, connectionId)}/connect/complete`,
      {},
    ),
  );
}

/** Close the sign-in browser without saving. A first sign-in that never finished removes the account (`account: null`). */
export async function cancelBrowserAccountSignIn(projectId: string, connectionId: string) {
  return unwrap(await backendApi.post<{ account: BrowserAccount | null }>(`${one(projectId, connectionId)}/connect/cancel`, {}));
}

/** Disconnect a Browser account: delete its browser profile and remove the account. */
export async function removeBrowserAccount(projectId: string, connectionId: string) {
  return unwrap(await backendApi.delete<{ deleted: true }>(one(projectId, connectionId)));
}
