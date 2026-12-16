/**
 * Where `/workspaces/<id>` lands. One answer for both of the page's navigations
 * (the landing redirect and the `?q=` strip), so they cannot race.
 *
 * - `wait`: draw nothing and navigate nowhere yet (a flag or the workspace row
 *   is loading).
 * - `review`: open the workspace's Review page: what needs the person,
 *   ranked, is the home.
 * - `space`: open the person's own space (`/chat`, their chat with My
 *   Kortix); a `?q=` prompt rides in the prefill store.
 * - `home`: project home. When the person asked for a new session
 *   (`newSessionHref`: the sidebar Sessions `+`, Cmd+J) or the first chat
 *   (`firstChatHref`), when the workspace's setup is not finished (the home
 *   draws the setup wizard), or came with a prompt to send while Spaces is off.
 */
export type HomeLanding = { kind: 'wait' } | { kind: 'review' } | { kind: 'space' } | { kind: 'home' };

/** The workspace's setup (`metadata.onboarding_completed_at`): `pending` until it is stamped, `loading` while the row is read. */
export type WorkspaceSetup = 'loading' | 'pending' | 'done';

export function resolveHomeLanding(input: {
  flagLoading: boolean;
  channelsOn: boolean;
  setup: WorkspaceSetup;
  /** `?new=1` (`isNewSessionRequested`): the new-session composer, never Review or the space. */
  newSessionRequested?: boolean;
  /** `?chat=first` (`isFirstChatRequested`): the setup's first chat, never Review. */
  firstChatRequested?: boolean;
  /** `?q=<prompt>` (`/workspaces/start`): a prompt to send, so a composer, never Review. */
  promptPending?: boolean;
}): HomeLanding {
  if (input.newSessionRequested || input.firstChatRequested) return { kind: 'home' };
  // Review is the home (the `review_home` flag graduated on 2026-12-15), once
  // the setup is done: until then the home's setup wizard is the first run.
  if (!input.promptPending) {
    if (input.setup === 'loading') return { kind: 'wait' };
    return input.setup === 'pending' ? { kind: 'home' } : { kind: 'review' };
  }
  if (input.flagLoading) return { kind: 'wait' };
  if (!input.channelsOn) return { kind: 'home' };
  // `/chat` creates the personal space on its first open: nothing to wait for.
  return { kind: 'space' };
}
