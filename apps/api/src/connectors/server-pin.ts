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
 * The rule: an existing connector that holds a credential (a bound secret, or
 * a connection) and calls a server it chooses (MCP, OpenAPI, Postman,
 * GraphQL, HTTP) moves to a new origin only in a sync a person approved:
 *
 * - `all`: a person who manages connectors asks the Sync (`POST
 *   /connectors/workspaces/:id/connectors/sync`, Retry on the connector's
 *   page), the action the hold message names;
 * - one slug, any server: a connector route wrote that connector (the route
 *   refuses an agent's unapproved server itself);
 * - one slug, the origins a person's own config save declares for it.
 *
 * Any other sync keeps the stored server, actions and hash, and says why on
 * the row (`last_error`). Kortix's own connectors (`kortix`, the toolbox) and
 * the providers whose server Kortix decides (Composio, channels, computers,
 * Apps) are out of scope.
 */
import { connectorActions, connectorConnections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import type { Actor } from '../iam/actor';
import { configPrincipalKindOf } from '../iam/path-access';
import type { ConfigWriterRef, ConnectorSpec } from '../projects/surface';
import { db } from '../shared/db';
import { kortixAgentServiceForUrl } from './kortix-agent/host';
import type { NormalizedAction } from './types';

/** The server moves a person approved in one sync ({@link approves}). */
export type ServerMoveApproval = 'all' | ReadonlyMap<string, 'any' | ReadonlySet<string>>;

/** The providers whose server the connector's own config chooses. */
const PINNED_PROVIDERS: ReadonlySet<string> = new Set(['mcp', 'openapi', 'postman', 'graphql', 'http']);

/** The origin of an absolute URL, lower case; null for anything else (a relative server, a repository path). */
export function originOf(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim())) return null;
  try {
    return new URL(value.trim()).origin.toLowerCase();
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

/** Whether `approval` lets connector `slug` move to every origin of `moved`. */
export function approves(approval: ServerMoveApproval | undefined, slug: string, moved: readonly string[]): boolean {
  if (approval === 'all') return true;
  const approved = approval?.get(slug);
  if (approved === 'any') return true;
  return approved !== undefined && moved.every((origin) => approved.has(origin));
}

/** The origins of `next` that `pinned` does not hold: the move a person must approve. */
export function movedOrigins(pinned: ReadonlySet<string>, next: readonly string[]): string[] {
  return next.filter((origin) => !pinned.has(origin));
}

/** The row's `last_error` while a move waits: what moves, where the credential stays, and who applies it. */
export function heldMoveMessage(slug: string, moved: readonly string[], pinned: ReadonlySet<string>): string {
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

/**
 * The approval a connector route's sync carries for the one connector it
 * wrote (`slug`): any server, when the writer is a person (the route refuses
 * an agent's unapproved server itself, and a person's edit is the approval).
 * None for an agent, a session, a key or Kortix.
 */
export async function routeApproval(writer: ConfigWriterRef | undefined, slug: string | undefined): Promise<ServerMoveApproval | undefined> {
  if (!slug || !writer) return undefined;
  const context = await writer();
  if (!context || context.system || context.sessionPrincipal) return undefined;
  return (await actsAsPerson(context.actor)) ? new Map([[slug, 'any' as const]]) : undefined;
}
