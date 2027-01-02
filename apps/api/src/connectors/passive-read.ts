import type { Context } from 'hono';
import { canonicalConnectorAlias } from '../shared/connector-alias';
import { dbConnectorRouterDeps } from './db-deps';
import { handleCall } from './gateway';
import { callPolicySetOf, principalMayUseConnector } from './principal-access';
import type { CatalogConnector, ConnectorPrincipal, ConnectorRouterDeps } from './router-contract';

/** A read by what it needs: a connector for `app` that has `action`. */
export interface PassiveRead { app: string; action: string; args: Record<string, unknown> }

/** Accounts tried for one read. A workspace can hold several GitHub accounts, and only one reaches a repository. */
const MAX_ACCOUNTS = 3;

const serves = (connector: CatalogConnector, read: PassiveRead) =>
  `${connector.slug} ${connector.name}`.toLowerCase().includes(read.app) &&
  connector.actions.some((action) => action.path === read.action && action.risk === 'read');

/**
 * Reads through the caller's own connectors that nobody asked for by name (a
 * link's hover card). Each one is an ordinary gateway call as the caller, with
 * the same connector access, accounts, policies and audit row. `passive` makes
 * the gateway refuse what a rule gates, so a hover never asks for an approval.
 * Undefined: no connector answered.
 */
export function passiveReader(
  deps: Pick<ConnectorRouterDeps, 'listCatalog' | 'makeGatewayDeps'>,
  principal: ConnectorPrincipal,
): (read: PassiveRead) => Promise<unknown> {
  let catalog: Promise<CatalogConnector[]> | null = null;
  return async (read) => {
    catalog ??= deps.listCatalog(principal, { includeSchemas: false });
    for (const connector of (await catalog).filter((entry) => serves(entry, read))) {
      if (!principalMayUseConnector(principal, canonicalConnectorAlias(connector.slug))) continue;
      const accounts = [...(connector.accounts ?? [])].sort((a, b) => Number(b.is_default) - Number(a.is_default));
      for (const account of accounts.length ? accounts.slice(0, MAX_ACCOUNTS).map((a) => a.connection_id) : [null]) {
        const result = await handleCall(deps.makeGatewayDeps({ ...principal, requestedConnectorAccount: account }), {
          projectId: principal.projectId,
          accountId: principal.accountId,
          subject: principal.subject,
          sessionId: principal.sessionId,
          actingTokenId: principal.tokenId ?? null,
          connectorSlug: connector.slug,
          actionPath: read.action,
          args: read.args,
          policySet: callPolicySetOf(principal, connector.slug),
          agentGrant: principal.agentGrant ?? null,
          passive: true,
        });
        if (result.status === 'ok' && !result.upstreamError) return result.output;
      }
    }
    return undefined;
  };
}

/** The reader for this request, or undefined when the caller may not use connectors here. */
export async function passiveConnectorReader(c: Context, projectId: string) {
  const principal = await dbConnectorRouterDeps.resolveProjectPrincipal(c, projectId);
  return principal ? passiveReader(dbConnectorRouterDeps, principal) : undefined;
}
