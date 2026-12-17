/**
 * The connector providers a connector creator (Drive-style Access Plan AD89,
 * not an administrator) may add: each brings its own credential. `channel`,
 * `app` and `computer` carry the channel install's, an App's or a computer's
 * authority, so only a connector administrator (`project.connector.write`)
 * adds them. The connector route (`routes/admin.ts`) and a config save
 * (`projects/config-source/creator-reach.ts`) read this one list.
 */
export const CREATOR_PROVIDERS: ReadonlySet<string> = new Set(['composio', 'mcp', 'openapi', 'postman', 'graphql', 'http']);

/**
 * A `spec` that is a repository path, not a URL (Strix review 13): the server is the file's (`servers[0].url`), which
 * no approval of a URL covers and a later edit of the file moves. Only a person who administers connectors adds one.
 */
export function repositorySpecOf(draft: Record<string, unknown>): string | null {
  const spec = typeof draft.spec === 'string' ? draft.spec.trim() : '';
  return spec && !/^[a-z][a-z0-9+.-]*:\/\//i.test(spec) ? spec : null;
}
