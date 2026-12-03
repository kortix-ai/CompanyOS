/**
 * An account of a Kortix agent-identity connector needs no sign-in: Kortix
 * mints its credential, the account's empty encrypted state (./state.ts), the
 * first time the account is set up or used. Idempotent.
 */
import { and, eq, ne } from 'drizzle-orm';
import { connectorConnections, connectors } from '@kortix/db';
import { db } from '../../shared/db';
import { logger } from '../../lib/logger';
import { resolveConnectionCredentialValue, upsertConnectionCredential } from '../credentials';
import { upsertConnectorInManifest } from '../manifest-crud';
import { KORTIX_AGENT_SLUGS, KORTIX_AGENT_TITLES, kortixAgentMcpUrl, kortixAgentServiceForUrl, type KortixAgentService } from './host';
import { encodeAccountState } from './state';

export async function ensureKortixAgentAccount(input: {
  projectId: string;
  connectorId: string;
  connectionId: string;
  service: KortixAgentService;
}): Promise<string> {
  const existing = await resolveConnectionCredentialValue({ connectorId: input.connectorId, connectionId: input.connectionId });
  if (existing !== null) return existing;
  const value = encodeAccountState({ ...input, data: {} });
  // Lands only on a live account: minting never turns a revoked account back on.
  await upsertConnectionCredential({ ...input, value });
  return value;
}

/**
 * A person added an account to a connector: when it is a Kortix agent-identity
 * connector, mint the account now, so it is ready with no sign-in step. True
 * when it minted (or found) the credential; false for any other connector.
 */
export async function provisionKortixAgentAccountIfOwn(input: {
  projectId: string;
  connectorId: string;
  connectionId: string;
  providerType: string;
  config: unknown;
}): Promise<boolean> {
  if (input.providerType !== 'mcp') return false;
  const service = kortixAgentServiceForUrl(String((input.config as { url?: unknown } | null)?.url ?? ''));
  if (!service) return false;
  await ensureKortixAgentAccount({ projectId: input.projectId, connectorId: input.connectorId, connectionId: input.connectionId, service });
  return true;
}

/**
 * Why a person may not add this account, or null. A Kortix agent-identity
 * connector keeps exactly one account: inside it every agent, and every
 * person calling on their own, has a private key ring (./caller.ts), so a
 * second account would only split the same callers across two of them.
 * Re-adding the existing account by its label stays allowed (it repairs it).
 */
export async function kortixAgentAccountRefusal(input: {
  connectorId: string;
  providerType: string;
  config: unknown;
  label: string;
}): Promise<string | null> {
  if (input.providerType !== 'mcp') return null;
  const service = kortixAgentServiceForUrl(String((input.config as { url?: unknown } | null)?.url ?? ''));
  if (!service) return null;
  const [other] = await db
    .select({ label: connectorConnections.label })
    .from(connectorConnections)
    .where(
      and(
        eq(connectorConnections.connectorId, input.connectorId),
        // Only the shared account counts: a member-owned row is reachable by
        // its owner alone, so it must never refuse anyone else's add.
        eq(connectorConnections.ownerType, 'project'),
        ne(connectorConnections.status, 'revoked'),
        ne(connectorConnections.label, input.label),
      ),
    )
    .limit(1);
  return other
    ? `${KORTIX_AGENT_TITLES[service]} keeps one account: inside it every agent, and every person calling on their own, has a private ${service === 'payments' ? 'wallet' : 'vault'}. Use that account.`
    : null;
}

/**
 * A Kortix agent service in the workspace, installed when its flag turns on
 * (`agent_vault`, `agent_payments`): written to kortix.yaml like a catalog
 * install, after which sync mints the account and every agent may call it
 * (./host.ts `isPerCallerConnectorSlug`). Does nothing when the workspace
 * already has it under any slug. Never throws: the flag stays on, and a
 * person can still install it from the catalog.
 */
export async function installKortixAgentService(service: KortixAgentService, projectId: string, accountId: string): Promise<void> {
  try {
    const rows = await db
      .select({ providerType: connectors.providerType, config: connectors.config })
      .from(connectors)
      .where(eq(connectors.projectId, projectId));
    if (rows.some((r) => r.providerType === 'mcp' && kortixAgentServiceForUrl(String((r.config as { url?: unknown } | null)?.url ?? '')) === service)) return;
    const result = await upsertConnectorInManifest(projectId, accountId, {
      slug: KORTIX_AGENT_SLUGS[service].replace(/_/g, '-'),
      name: KORTIX_AGENT_TITLES[service],
      provider: 'mcp',
      url: kortixAgentMcpUrl(service),
      create_only: true,
    });
    if (!result.ok) logger.warn('[kortix-agent] install on flag failed', { service, projectId, error: result.error });
  } catch (error) {
    logger.warn('[kortix-agent] install on flag failed', { service, projectId, error: error instanceof Error ? error.message : String(error) });
  }
}
