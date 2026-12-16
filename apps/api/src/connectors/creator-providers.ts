/**
 * The connector providers a connector creator (Drive-style Access Plan AD89,
 * not an administrator) may add: each brings its own credential. `channel`,
 * `app` and `computer` carry the channel install's, an App's or a computer's
 * authority, so only a connector administrator (`project.connector.write`)
 * adds them. The connector route (`routes/admin.ts`) and a config save
 * (`projects/config-source/creator-reach.ts`) read this one list.
 */
export const CREATOR_PROVIDERS: ReadonlySet<string> = new Set(['composio', 'mcp', 'openapi', 'postman', 'graphql', 'http']);
