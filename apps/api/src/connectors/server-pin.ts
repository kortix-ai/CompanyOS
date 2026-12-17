/**
 * Strix review 15: a connector's credential stays on the server a person
 * approved.
 *
 * A config save holds a session's move of a connector to a server no person
 * approved (`projects/config-source/apply-change.ts` `serverRefusal`), and the
 * connector routes refuse it (`routes/custom-source.ts` `customSourceRefusal`).
 * Repository content also reaches the connector rows without a save: a git
 * push, a change request merge, the periodic sweep. Each runs
 * `syncProjectConnectors`, which re-resolves the catalog (an MCP `tools/list`
 * sends the bound secret) and rewrites the stored server, while the bound
 * secret and the connections stay. So the sync is the last place that decides.
 *
 * The rule: a stored connector that calls a server it chooses (MCP,
 * OpenAPI, Postman, GraphQL, HTTP) moves to a new origin only in a sync a
 * person approved, also when it holds no credential (Strix review 23: a
 * later secret binding covers the stored server). A secret
 * binding the stored row does not hold (a new connector's, or one added to a
 * connector that held none, even to a name with no value yet) is applied only
 * in such a sync (Strix review 16):
 *
 * - `all`: a person who manages connectors asks the Sync (`POST
 *   /connectors/workspaces/:id/connectors/sync`, Retry on the connector's
 *   page), the action the hold message names;
 * - one slug: the exact origins a person's own change names for it, in a
 *   config save or a connector route, read from the change's own before and
 *   after (`approvalOfChange`). Never a spec document's servers: the sync
 *   reads the document at the head, which can change after the save. A
 *   change that leaves the server alone (a rename, a policy, access) approves
 *   nothing. A base that does not parse approves nothing.
 *
 * A change that binds a secret approves that secret only, on the servers
 * the stored row holds and the ones the change itself names; a server move
 * approves no secret binding (Strix review 18).
 *
 * Origins are read as a URL parser reads them (`https:host` is
 * `https://host`). A Postman request whose scheme or host is a variable
 * (`{{proto}}://host`, `https://{{host}}`, `{{baseUrl}}/path`) names no server
 * a person can approve, so a credential is never added or moved to one
 * (Strix review 18). Any other sync keeps the stored server, actions and hash,
 * and says why on the row (`last_error`); a new connector is not added. Kortix's
 * own connectors (`kortix`, the toolbox) and the providers whose server Kortix
 * decides (Composio, channels, computers, Apps) are out of scope.
 */
import { connectorActions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import type { Actor } from '../iam/actor';
import { configPrincipalKindOf } from '../iam/path-access';
import { actsAsFullIdentity } from '../iam/person-credential';
import { type ConfigWriterRef, type ConnectorSpec, extractConnectors } from '../projects/surface';
import { db } from '../shared/db';
import { kortixAgentServiceForUrl } from './kortix-agent/host';
import { namesServerThroughVariable, serverPartOf } from './server-part';
import type { NormalizedAction } from './types';

/**
 * What one sync may apply for one connector: the exact origins a person's
 * change names for it ({@link approvalOfChange}), and the secret it binds. A
 * spec document's servers are not among them: the sync reads the document at
 * the head, which can change after the person saved (Strix review 17).
 */
export interface SlugApproval {
  readonly origins: ReadonlySet<string>;
  /** The secret name (upper case) the change binds, which the before did not bind; null: none (Strix review 18). */
  readonly binds: string | null;
}

/** The server moves a person approved in one sync ({@link approves}). */
export type ServerMoveApproval = 'all' | ReadonlyMap<string, SlugApproval>;

/** The providers whose server the connector's own config chooses. */
const PINNED_PROVIDERS: ReadonlySet<string> = new Set(['mcp', 'openapi', 'postman', 'graphql', 'http']);

/**
 * The origin of an http(s) URL as a URL parser reads it, lower case: the one
 * the fetch contacts (`https:host` → `https://host`, Strix review 16). Null for
 * anything else (a relative server, a repository path).
 */
export function originOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** The key of a server named through a Postman variable: it equals no origin, and nothing approves it (Strix review 18). */
const VARIABLE_SERVER = 'variable:';

/** The server a call target reaches: its origin, a {@link VARIABLE_SERVER} key when its scheme or host is a variable, null when it names none. */
function serverOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  // Strix review 20: decided by the URL parser (`namesServerThroughVariable`), never by the text.
  return namesServerThroughVariable(value) ? `${VARIABLE_SERVER}${serverPartOf(value).toLowerCase()}` : originOf(value);
}

const origins = (values: unknown[]): string[] => [...new Set(values.map(serverOf).filter((o): o is string => o !== null))];
const shown = (origin: string): string => (origin.startsWith(VARIABLE_SERVER) ? origin.slice(VARIABLE_SERVER.length) : origin);

/** The origins a spec names itself: its MCP `url`, GraphQL `endpoint`, HTTP `base_url`. A spec document's servers come with its catalog. */
export function declaredOrigins(spec: Pick<ConnectorSpec, 'url' | 'endpoint' | 'baseUrl'>): string[] {
  return origins([spec.url, spec.endpoint, spec.baseUrl]);
}

/** The origins a resolved catalog calls: its server, and each action's own (an OpenAPI operation's `servers`, a Postman request's URL). */
export function catalogOrigins(catalog: { server: string | null; actions: readonly NormalizedAction[] }): string[] {
  return origins([catalog.server, ...catalog.actions.flatMap((a) => bindingTargets(a.binding as unknown as Record<string, unknown>))]);
}

function bindingTargets(binding: Record<string, unknown> | null | undefined): unknown[] {
  if (!binding) return [];
  return [binding.server, binding.url];
}

/** Whether `spec` binds a secret the stored row `ex` does not hold (a new connector's binding included). */
export function bindsNewSecret(ex: { authSecret: string | null } | null | undefined, spec: Pick<ConnectorSpec, 'auth'>): boolean {
  return Boolean(spec.auth.secret) && spec.auth.secret!.toUpperCase() !== (ex?.authSecret ?? '').toUpperCase();
}

/**
 * The origins connector `ex` (null: not stored yet) may call with the
 * credential `spec` gives it, or null when no pin applies: a provider whose
 * server Kortix decides, Kortix's own server, or a new connector with no
 * secret. A secret binding the stored row does not hold gets no origin
 * (Strix review 16): no person approved that credential on any server yet.
 * Approving a server for one credential does not approve it for another.
 * Strix review 23: every stored connector is pinned, a connector that holds
 * no credential too. A later person's secret binding covers the stored
 * server ({@link approves} `stored`), so only a person may move that server.
 */
export async function pinnedOrigins(
  ex: StoredConnector | null,
  spec: Pick<ConnectorSpec, 'provider' | 'url' | 'auth'>,
): Promise<Set<string> | null> {
  if (!PINNED_PROVIDERS.has(spec.provider) && !(ex && PINNED_PROVIDERS.has(ex.providerType))) return null;
  if (spec.provider === 'mcp' && spec.url && kortixAgentServiceForUrl(spec.url)) return null;
  if (bindsNewSecret(ex, spec)) return new Set();
  return ex ? storedOrigins(ex) : null;
}

/** The stored connector row the pin reads. */
export type StoredConnector = { connectorId: string; providerType: string; authSecret: string | null; config: unknown };

/** The origins the stored row `ex` calls: its config server and its actions' servers. None for a connector not stored yet. */
export async function storedOrigins(ex: StoredConnector | null | undefined): Promise<Set<string>> {
  if (!ex) return new Set();
  const config = (ex.config ?? {}) as Record<string, unknown>;
  const actions = await db.select({ binding: connectorActions.binding }).from(connectorActions).where(eq(connectorActions.connectorId, ex.connectorId));
  return new Set(origins([config.url, config.endpoint, config.baseUrl, config.server, ...actions.flatMap((a) => bindingTargets(a.binding))]));
}

/**
 * Whether `approval` lets connector `slug` call every origin of `moved`.
 * `binding`: the secret the sync would bind that the stored row does not
 * hold, or null. A binding needs a person's change that binds that same
 * secret, and then covers the servers the stored row holds (`stored`) and the
 * ones the change names; a server move approves no binding (Strix review 18).
 * Nothing approves a server named through a variable, not even a person's
 * Sync.
 */
export function approves(
  approval: ServerMoveApproval | undefined,
  slug: string,
  moved: readonly string[],
  binding: string | null = null,
  stored: ReadonlySet<string> = new Set(),
): boolean {
  if (moved.some((origin) => origin.startsWith(VARIABLE_SERVER))) return false;
  if (approval === 'all') return true;
  const approved = approval?.get(slug);
  if (!approved) return false;
  if (binding !== null && approved.binds !== binding.toUpperCase()) return false;
  return moved.every((origin) => approved.origins.has(origin) || (binding !== null && stored.has(origin)));
}

/** What one connector's spec says about its server: the origins it names, the secret it binds. Null: the entry did not read. */
export type ServerDeclaration = { readonly origins: readonly string[]; readonly secret: string | null } | null;

/** Each connector's {@link ServerDeclaration}, by slug: `specs` that read, `unread` slugs whose entry did not. */
export function serverDeclarations(
  specs: readonly Pick<ConnectorSpec, 'slug' | 'url' | 'endpoint' | 'baseUrl' | 'auth'>[],
  unread: readonly string[] = [],
): Map<string, ServerDeclaration> {
  const out = new Map<string, ServerDeclaration>(unread.map((slug) => [slug, null]));
  for (const spec of specs) out.set(spec.slug, { origins: declaredOrigins(spec), secret: spec.auth.secret?.toUpperCase() ?? null });
  return out;
}

/**
 * Strix reviews 16, 17 and 18: what a person's change approves, read from
 * the change's own before and after. Per connector, the exact origins the
 * after names that the before did not, and the secret the after binds that
 * the before did not (`binds`). A server the before already named (one
 * another writer staged) is not approved, also when the change binds a
 * secret. Never a spec document's servers. A connector whose server and
 * secret the change leaves alone gets nothing. `before` null (it did not
 * parse) or an entry that did not read approves nothing: a repair does not
 * approve what an earlier unread change put there.
 */
export function approvalOfChange(before: ReadonlyMap<string, ServerDeclaration> | null, after: ReadonlyMap<string, ServerDeclaration>): Map<string, SlugApproval> {
  const out = new Map<string, SlugApproval>();
  if (!before) return out;
  // Strix review 19: a slug the before does not name can be a rename. It keeps what every entry the change removed
  // named, so a rename approves no server and no secret another writer staged under the old slug.
  const removed = [...before].filter(([slug]) => !after.has(slug)).map(([, declaration]) => declaration);
  const renamedFrom = removed.some((declaration) => declaration === null)
    ? null
    : { origins: removed.flatMap((d) => d!.origins), secrets: removed.flatMap((d) => (d!.secret ? [d!.secret] : [])) };
  for (const [slug, next] of after) {
    const prior = before.get(slug);
    if (!next || prior === null) continue;
    const was = prior ? { origins: prior.origins, secrets: prior.secret ? [prior.secret] : [] } : renamedFrom;
    if (!was) continue;
    const binds = next.secret !== null && !was.secrets.includes(next.secret) ? next.secret : null;
    const origins = next.origins.filter((origin) => !was.origins.includes(origin));
    if (origins.length > 0 || binds !== null) out.set(slug, { origins: new Set(origins), binds });
  }
  return out;
}

/** The origins of `next` that `pinned` does not hold: the move a person must approve. */
export function movedOrigins(pinned: ReadonlySet<string>, next: readonly string[]): string[] {
  return next.filter((origin) => !pinned.has(origin));
}

/**
 * The sync error while a change waits: what it would send where, what
 * stays, and who applies it. `added`: a new connector, not added. `bound`: a
 * secret the stored row does not hold, not bound. `moved`: a server move.
 */
export function heldMoveMessage(slug: string, moved: readonly string[], pinned: ReadonlySet<string>, kind: 'added' | 'bound' | 'moved', secret: string | null): string {
  const kept = `It keeps its credential on ${[...pinned].map(shown)[0] ?? 'its current server'}.`;
  const variables = moved.filter((origin) => origin.startsWith(VARIABLE_SERVER)).map(shown);
  if (variables.length > 0) {
    const outcome = kind === 'added' ? 'It was not added.' : kind === 'bound' ? `The secret ${secret ?? ''} was not bound.` : kept;
    return `Connector "${slug}" names its server through a variable (${variables.join(', ')}), so no person can approve where its credential goes. ${outcome} Write the server out in the request URL, or define the variable in the collection.`;
  }
  const apply = "A person who manages connectors applies it with Retry on any connector's page or `kortix connectors sync` (both sync the connectors).";
  if (kind === 'added') return `Connector "${slug}" would send its secret to ${moved.join(', ')}, which no person approved, so it was not added. ${apply}`;
  if (kind === 'bound') return `Connector "${slug}" would send the secret ${secret ?? ''} to ${moved.join(', ')}, which no person approved for it, so it was not bound. ${apply}`;
  return `Connector "${slug}" moves to ${moved.join(', ')}, which no person approved. ${kept} ${apply}`;
}

/**
 * Strix review 19: the row's `last_error` while a change waits. The detailed
 * message ({@link heldMoveMessage}) names servers and secrets from the
 * declaring config file, so only the sync result carries it, marked with that
 * file (`readableSync`). This text names neither.
 */
export function heldMoveNotice(slug: string, moved: readonly string[], kind: 'added' | 'bound' | 'moved'): string {
  if (moved.some((origin) => origin.startsWith(VARIABLE_SERVER))) {
    return `A change to connector "${slug}" names its server through a variable, so no person can approve where its credential goes. It keeps its stored server and credential until the config names a fixed server.`;
  }
  const what = kind === 'bound' ? 'binds a secret on a server' : kind === 'moved' ? 'moves it to a server' : 'sends its credential to a server';
  return `A change to connector "${slug}" ${what} no person approved, so it waits for a person. It keeps its stored server and credential. A person who manages connectors applies it with Retry on any connector's page or \`kortix connectors sync\`.`;
}

/** Whether the server pin covers a connector of this provider and URL: a provider whose own config chooses its server, not Kortix's own. */
export function serverPinApplies(provider: string, url: unknown): boolean {
  return PINNED_PROVIDERS.has(provider) && !(provider === 'mcp' && typeof url === 'string' && kortixAgentServiceForUrl(url));
}

/** Strix review 19: the servers the stored row `ex` names through a variable, as written. A credential is stored for none of them. */
export async function storedVariableServers(ex: StoredConnector): Promise<string[]> {
  return [...(await storedOrigins(ex))].filter((origin) => origin.startsWith(VARIABLE_SERVER)).map(shown);
}

/**
 * Whether the request approves a server as a person (Strix review 17): the
 * person's full identity (a browser session or an account-wide personal
 * token, `actsAsFullIdentity`), never an OAuth token, an App viewer token or
 * a workspace-scoped token, and not through a session, an agent or a key.
 */
export async function approvesAsPerson(authType: string | undefined, actor: Actor | null | undefined): Promise<boolean> {
  return actor ? actsAsFullIdentity(authType, actor) && (await configPrincipalKindOf(actor)) === 'person' : false;
}

/** Each connector's {@link ServerDeclaration} in an edited manifest, as the sync will read it. */
function declarationsOfManifest(manifest: { raw: Record<string, unknown> }): Map<string, ServerDeclaration> {
  const extracted = extractConnectors(manifest as Parameters<typeof extractConnectors>[0]);
  return serverDeclarations(extracted.specs, extracted.errors.map((error) => error.slug));
}

/**
 * Wraps a connector route's manifest edit: `into.approval` holds what that
 * edit, and only it, changes about each connector's server
 * ({@link approvalOfChange}). A retry reruns the edit and records again.
 */
export function recordingServerChange<M extends { raw: Record<string, unknown> }, R>(
  mutate: (manifest: M) => R,
  into: { approval?: Map<string, SlugApproval> },
): (manifest: M) => R {
  return (manifest) => {
    const before = declarationsOfManifest(manifest);
    const result = mutate(manifest);
    into.approval = approvalOfChange(before, declarationsOfManifest(manifest));
    return result;
  };
}

/**
 * The approval a connector route's sync carries: what the route's own change
 * declares (`changed`, {@link approvalOfChange}), when a person wrote it.
 * None for an agent, a session, a key or Kortix, and none for a change that
 * leaves every server alone (Strix review 16).
 */
export async function routeApproval(writer: ConfigWriterRef | undefined, changed: ReadonlyMap<string, SlugApproval> | undefined): Promise<ServerMoveApproval | undefined> {
  if (!writer || !changed?.size) return undefined;
  return (await writerIsPerson(writer)) ? changed : undefined;
}

/** Whether a route's writer approves as a person ({@link approvesAsPerson}): never Kortix, a session, an agent or a key. */
export async function writerIsPerson(writer: ConfigWriterRef | undefined): Promise<boolean> {
  const context = writer ? await writer() : null;
  if (!context || context.system || context.sessionPrincipal) return false;
  return approvesAsPerson(context.authType, context.actor);
}
