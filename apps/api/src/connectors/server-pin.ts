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
 * The rule: a connector that holds a credential (a bound secret, or a
 * connection) and calls a server it chooses (MCP, OpenAPI, Postman, GraphQL,
 * HTTP) moves to a new origin only in a sync a person approved. A new one
 * that binds a configured secret is added only in such a sync (Strix review
 * 16):
 *
 * - `all`: a person who manages connectors asks the Sync (`POST
 *   /connectors/workspaces/:id/connectors/sync`, Retry on the connector's
 *   page), the action the hold message names;
 * - one slug: the origins a person's own change declares for it, in a config
 *   save or a connector route, read from the change's own before and after
 *   (`approvalOfChange`), and the servers of a spec document the change
 *   names. A change that leaves the server alone (a rename, a policy, access)
 *   approves nothing. A base that does not parse approves nothing.
 *
 * Origins are read as a URL parser reads them (`https:host` is
 * `https://host`). Any other sync keeps the stored server, actions and hash,
 * and says why on the row (`last_error`); a new connector is not added. Kortix's
 * own connectors (`kortix`, the toolbox) and the providers whose server Kortix
 * decides (Composio, channels, computers, Apps) are out of scope.
 */
import { connectorActions, connectorConnections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import type { Actor } from '../iam/actor';
import { configPrincipalKindOf } from '../iam/path-access';
import { type ConfigWriterRef, type ConnectorSpec, extractConnectors } from '../projects/surface';
import { db } from '../shared/db';
import { kortixAgentServiceForUrl } from './kortix-agent/host';
import type { NormalizedAction } from './types';

/**
 * What one sync may apply for one connector: the origins a person's change
 * declares for it, and with `specServers` the servers of the spec document
 * the change names ({@link approvalOfChange}).
 */
export interface SlugApproval {
  readonly origins: ReadonlySet<string>;
  readonly specServers: boolean;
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

const origins = (values: unknown[]): string[] => [...new Set(values.map(originOf).filter((o): o is string => o !== null))];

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

/**
 * The origins the stored connector `ex` holds its credential on, or null
 * when no pin applies: a provider whose server Kortix decides, Kortix's own
 * server, or a connector that holds no credential (a move then sends none).
 */
export async function pinnedOrigins(
  ex: { connectorId: string; providerType: string; authSecret: string | null; config: unknown },
  spec: Pick<ConnectorSpec, 'provider' | 'url' | 'auth'>,
): Promise<Set<string> | null> {
  if (!PINNED_PROVIDERS.has(ex.providerType) && !PINNED_PROVIDERS.has(spec.provider)) return null;
  if (spec.provider === 'mcp' && spec.url && kortixAgentServiceForUrl(spec.url)) return null;
  const credentialed =
    Boolean(ex.authSecret || spec.auth.secret) ||
    (await db.select({ id: connectorConnections.connectorId }).from(connectorConnections).where(eq(connectorConnections.connectorId, ex.connectorId)).limit(1)).length > 0;
  if (!credentialed) return null;
  const config = (ex.config ?? {}) as Record<string, unknown>;
  const actions = await db.select({ binding: connectorActions.binding }).from(connectorActions).where(eq(connectorActions.connectorId, ex.connectorId));
  return new Set(origins([config.url, config.endpoint, config.baseUrl, config.server, ...actions.flatMap((a) => bindingTargets(a.binding))]));
}

/**
 * Whether `approval` lets connector `slug` move to every origin of `moved`:
 * origins its spec names (`declared`), or origins its resolved catalog calls
 * (`catalog`, which a change to its spec document approves).
 */
export function approves(approval: ServerMoveApproval | undefined, slug: string, moved: readonly string[], from: 'declared' | 'catalog'): boolean {
  if (approval === 'all') return true;
  const approved = approval?.get(slug);
  if (!approved) return false;
  if (from === 'catalog' && approved.specServers) return true;
  return moved.every((origin) => approved.origins.has(origin));
}

/** What one connector's spec says about its server: the origins it names, and its spec document. Null: the entry did not read. */
export type ServerDeclaration = { readonly origins: readonly string[]; readonly spec: string | null } | null;

/** Each connector's {@link ServerDeclaration}, by slug: `specs` that read, `unread` slugs whose entry did not. */
export function serverDeclarations(
  specs: readonly Pick<ConnectorSpec, 'slug' | 'url' | 'endpoint' | 'baseUrl' | 'spec'>[],
  unread: readonly string[] = [],
): Map<string, ServerDeclaration> {
  const out = new Map<string, ServerDeclaration>(unread.map((slug) => [slug, null]));
  for (const spec of specs) out.set(spec.slug, { origins: declaredOrigins(spec), spec: spec.spec ?? null });
  return out;
}

/**
 * Strix review 16: what a person's change approves, read from the change's
 * own before and after. Per connector, the origins the after names that the
 * before did not, and the spec document when the change sets it. A connector
 * whose server the change leaves alone gets nothing. `before` null (it did
 * not parse) or an entry that did not read approves nothing: a repair does
 * not approve what an earlier unread change put there.
 */
export function approvalOfChange(before: ReadonlyMap<string, ServerDeclaration> | null, after: ReadonlyMap<string, ServerDeclaration>): Map<string, SlugApproval> {
  const out = new Map<string, SlugApproval>();
  if (!before) return out;
  for (const [slug, next] of after) {
    const prior = before.get(slug);
    if (!next || prior === null) continue;
    const origins = next.origins.filter((origin) => !(prior?.origins ?? []).includes(origin));
    const specServers = next.spec !== null && next.spec !== (prior?.spec ?? null);
    if (origins.length > 0 || specServers) out.set(slug, { origins: new Set(origins), specServers });
  }
  return out;
}

/** The origins of `next` that `pinned` does not hold: the move a person must approve. */
export function movedOrigins(pinned: ReadonlySet<string>, next: readonly string[]): string[] {
  return next.filter((origin) => !pinned.has(origin));
}

/**
 * The origins a new connector may start on with the secret it binds: none,
 * so only a sync a person approved adds it (Strix review 16). Null when no pin
 * applies: a provider whose server Kortix decides, Kortix's own server, no
 * bound secret, or a secret that holds no value (the sync then sends none).
 * Approving the server of one credential does not approve it for another.
 */
export async function pinnedOriginsForNew(
  spec: Pick<ConnectorSpec, 'provider' | 'url' | 'auth'>,
  secretConfigured: (name: string) => Promise<boolean>,
): Promise<Set<string> | null> {
  if (!PINNED_PROVIDERS.has(spec.provider)) return null;
  if (spec.provider === 'mcp' && spec.url && kortixAgentServiceForUrl(spec.url)) return null;
  if (!spec.auth.secret || !(await secretConfigured(spec.auth.secret))) return null;
  return new Set();
}

/** The row's `last_error` while a move waits: what moves, where the credential stays, and who applies it. A new connector: why it was not added. */
export function heldMoveMessage(slug: string, moved: readonly string[], pinned: ReadonlySet<string>, added: boolean): string {
  if (added) {
    return (
      `Connector "${slug}" would send its secret to ${moved.join(', ')}, which no person approved, so it was not added. ` +
      "A person who manages connectors adds it with Retry on any connector's page or `kortix connectors sync` (both sync the connectors)."
    );
  }
  const stays = [...pinned][0];
  return (
    `Connector "${slug}" moves to ${moved.join(', ')}, which no person approved. It keeps its credential on ${stays ?? 'its current server'}. ` +
    "A person who manages connectors applies the move with Retry on the connector's page (it syncs the connectors)."
  );
}

/** Whether `actor` is a person acting as themselves: no session, no agent, no service account key. */
export async function actsAsPerson(actor: Actor | null | undefined): Promise<boolean> {
  return actor ? (await configPrincipalKindOf(actor)) === 'person' : false;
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
  const context = await writer();
  if (!context || context.system || context.sessionPrincipal) return undefined;
  return (await actsAsPerson(context.actor)) ? changed : undefined;
}
