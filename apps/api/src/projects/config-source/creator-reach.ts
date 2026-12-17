/**
 * The reach of a person who creates through a create permission (Drive-style
 * Access Plan AD89) but may not write: what they may use themselves. Strix
 * findings 6 and 7 of PR #14665.
 *
 * - An agent file that a person creates with `project.agent.create`, or edits
 *   with only the manage their creation gave them, declares permission lines
 *   within this reach (`findGrantEscalation`, the AD20/AD28 check, with this
 *   reach as the writer). Anything beyond is held as a suggestion for a
 *   manager.
 * - A connector that such a person adds, or edits with only their creator
 *   manage, binds (`auth.secret`) only a secret in this reach.
 *
 * The reach, per dimension:
 * - permissions: the IAM actions the person holds (`writerMayPerform`).
 * - connectors: every connector of the workspace, by slug, and every one the
 *   change declares. A person who is no guest calls each of them directly
 *   (`principalMayUseConnector`); a guest creates nothing. Never `all`: an
 *   agent that holds every connector holds the ones added later too.
 * - secrets: the shared values the person may read: `project.secret.read`,
 *   and each value of the name in the person's audience. A name with no
 *   value is out of reach: a value added later would go to a host the creator
 *   chose. Never `all`.
 * - apps: the Apps the person may open (`appsOpenableByUser`). Never `all`.
 *
 * `tools` give no authority outside the agent's own sandbox, so no tool line
 * is compared.
 */
import { apps, connectors, projectSecrets } from '@kortix/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { CREATOR_PROVIDERS, repositorySpecOf } from '../../connectors/creator-providers';
import { isPlatformConnectorSlug } from '../../connectors/kortix-agent/ensure';
import { reservedKortixAgentSlugRefusal } from '../../connectors/kortix-agent/host';
import type { AgentGrant } from '@kortix/db';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { canonicalTreePath } from '../../shared/config-folders';
import { db } from '../../shared/db';
import { parseManifestString } from '../manifest-io';
import { extractConnectors, RESERVED_CONNECTOR_SLUGS } from '../connectors';
import { filterSecretRowsByAudience } from '../lib/secret-audience';

/** What the reach reads: the person, the workspace, their IAM verdicts. */
export interface CreatorReachInput {
  projectId: string;
  accountId: string;
  userId: string;
  allowed: (action: string) => Promise<boolean>;
  /** The compiled manifest text of the change's after side: the connectors it declares are in reach. */
  afterManifest: string | null;
}

/** The person's reach, as the writer `findGrantEscalation` compares an agent's lines with. */
export interface CreatorReach {
  writer: AgentGrant;
  /** The secret NAMES (upper case) the person may read: the names `auth.secret` binds. */
  secretNames: ReadonlySet<string>;
}

export async function loadCreatorReach(input: CreatorReachInput): Promise<CreatorReach> {
  const [slugs, secrets, appSlugs] = await Promise.all([connectorSlugs(input), readableSecrets(input), openableApps(input)]);
  return {
    writer: { agent: 'creator', permissions: 'all', connectors: slugs, env: secrets.identifiers, apps: appSlugs },
    secretNames: new Set(secrets.names),
  };
}

async function connectorSlugs(input: CreatorReachInput): Promise<string[]> {
  const rows = await db.select({ slug: connectors.slug }).from(connectors).where(eq(connectors.projectId, input.projectId));
  return [...new Set([...rows.map((row) => row.slug), ...connectorSpecsOf(input.afterManifest).map((spec) => spec.slug)])];
}

/** The shared values the person may read, by identifier and by name: each value of the key must reach them. */
async function readableSecrets(input: CreatorReachInput): Promise<{ identifiers: string[]; names: string[] }> {
  if (!(await input.allowed(PROJECT_ACTIONS.PROJECT_SECRET_READ))) return { identifiers: [], names: [] };
  const rows = await db
    .select({ secretId: projectSecrets.secretId, identifier: projectSecrets.identifier, name: projectSecrets.name })
    .from(projectSecrets)
    .where(and(eq(projectSecrets.projectId, input.projectId), isNull(projectSecrets.ownerUserId)));
  const reached = new Set(
    (
      await filterSecretRowsByAudience({
        projectId: input.projectId,
        accountId: input.accountId,
        // A direct caller: the person is both subjects, no agent stands in.
        subject: { personId: input.userId, agentId: input.userId },
        rows,
      })
    ).map((row) => row.secretId),
  );
  const everyReached = (key: (row: (typeof rows)[number]) => string) => {
    const byKey = new Map<string, boolean>();
    for (const row of rows) byKey.set(key(row), (byKey.get(key(row)) ?? true) && reached.has(row.secretId));
    return [...byKey].filter(([, ok]) => ok).map(([k]) => k);
  };
  return {
    identifiers: everyReached((row) => row.identifier.toUpperCase()),
    names: everyReached((row) => row.name.toUpperCase()),
  };
}

async function openableApps(input: CreatorReachInput): Promise<string[]> {
  const rows = await db
    .select({ appId: apps.appId, accountId: apps.accountId, projectId: apps.projectId, accessMode: apps.accessMode, createdBy: apps.createdBy, slug: apps.slug })
    .from(apps)
    .where(eq(apps.projectId, input.projectId));
  if (rows.length === 0) return [];
  const { appsOpenableByUser } = await import('../../apps/access');
  const openable = await appsOpenableByUser(rows, input.userId);
  return rows.filter((row) => openable.has(row.appId)).map((row) => row.slug.toLowerCase());
}

/** The connectors one side declares. A side that does not parse syncs no connector, so it declares none. */
function connectorSpecsOf(manifestText: string | null) {
  if (!manifestText?.trim()) return [];
  try {
    return extractConnectors(parseManifestString(manifestText)).specs;
  } catch {
    return [];
  }
}

/** Each connector's bound secret NAME (`auth.secret`, upper case) on one side, by slug. */
export function boundSecretsOf(manifestText: string | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const spec of connectorSpecsOf(manifestText)) if (spec.auth.secret) out.set(spec.slug, spec.auth.secret.toUpperCase());
  return out;
}

/** A connector the change adds that no connector creator may add, and why ({@link connectorBeyondCreatorReach}). */
export interface ConnectorBeyondReach {
  connector: string;
  provider: string;
  /**
   * `provider`: only an administrator adds it. `taken`: the slug names a built-in, reserved or existing connector.
   * `spec`: its server comes from a repository file (`spec`, Strix review 13).
   */
  why: 'provider' | 'taken' | 'spec';
  /** `spec`: the repository path. */
  spec?: string;
}

/** A slug Kortix keeps for its own connectors: the platform connectors, the channel names, Git hosting, the Kortix services. */
function reservedForKortix(slug: string): boolean {
  return (
    isPlatformConnectorSlug(slug) ||
    RESERVED_CONNECTOR_SLUGS.has(slug) ||
    slug.startsWith('git-hosting-') ||
    reservedKortixAgentSlugRefusal(slug, 'none', null) !== null
  );
}

/**
 * The first connector the change adds, or moves to another provider, that a
 * connector creator (AD89, no `project.connector.write`) may not add, as the
 * connector route decides it:
 * - its provider is outside {@link CREATOR_PROVIDERS} (`channel`, `app`,
 *   `computer`; Strix review 4);
 * - its slug is new to kortix.yaml but Kortix keeps it, or a connector row of
 *   the workspace holds it already (a built-in such as Kortix Toolbox, a
 *   computer connector): the entry would replace that connector's rules or
 *   endpoint (Strix review 5).
 * Null: every new connector is a creator's.
 */
export async function connectorBeyondCreatorReach(projectId: string, beforeText: string | null, afterText: string | null): Promise<ConnectorBeyondReach | null> {
  const beforeSpecs = connectorSpecsOf(beforeText);
  const before = new Map(beforeSpecs.map((spec) => [spec.slug, spec.provider]));
  const beforeSpec = new Map(beforeSpecs.map((spec) => [spec.slug, spec.spec]));
  const added: ConnectorBeyondReach[] = [];
  for (const spec of connectorSpecsOf(afterText)) {
    // Strix review 13: a spec the change sets to a repository path, as the connector route refuses it.
    const repository = spec.spec !== beforeSpec.get(spec.slug) ? repositorySpecOf({ spec: spec.spec }) : null;
    if (repository) return { connector: spec.slug, provider: spec.provider, why: 'spec', spec: repository };
    if (before.get(spec.slug) === spec.provider) continue;
    if (!CREATOR_PROVIDERS.has(spec.provider)) return { connector: spec.slug, provider: spec.provider, why: 'provider' };
    if (before.has(spec.slug)) continue;
    if (reservedForKortix(spec.slug)) return { connector: spec.slug, provider: spec.provider, why: 'taken' };
    added.push({ connector: spec.slug, provider: spec.provider, why: 'taken' });
  }
  if (added.length === 0) return null;
  const rows = await db
    .select({ slug: connectors.slug })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), inArray(connectors.slug, added.map((a) => a.connector))));
  const taken = new Set(rows.map((row) => row.slug));
  return added.find((a) => taken.has(a.connector)) ?? null;
}

/** The remote address a connector spec points its calls at, or null: a toolkit, a repository file. */
function remoteServerOf(spec: { url: string | null; endpoint: string | null; spec: string | null } | undefined): string | null {
  for (const value of [spec?.url, spec?.endpoint, spec?.spec]) {
    // Strix review 16: an absolute URL as a URL parser reads it, `https:host` (no `//`) included.
    if (typeof value === 'string' && value.trim() && URL.canParse(value.trim())) return value.trim();
  }
  return null;
}

/**
 * Strix reviews 14 and 15: the first connector a session's config save points
 * at a server no person approved, as the connector route asks an agent caller
 * (connectors/routes/custom-source.ts `customSourceRefusal`): a `base_url`
 * the change sets or moves (it redirects every call of the profile, the
 * stored credential included), a repository `spec` it sets, a repository
 * spec file it writes (`written`: the file's `servers` are the connector's
 * server), or a remote `url`, `endpoint` or `spec` the change sets that no
 * connector of the workspace has and the catalogue does not publish (an MCP
 * URL). Null: every server the change names is approved.
 */
export async function connectorServerBeyondAgent(
  projectId: string,
  beforeText: string | null,
  afterText: string | null,
  written: ReadonlySet<string> = new Set(),
): Promise<{ connector: string; server: string } | null> {
  const before = new Map(connectorSpecsOf(beforeText).map((spec) => [spec.slug, spec]));
  // Strix review 23: the path a store opens (`specs//a.yaml`, `specs/./a.yaml`, `./specs/a.yaml/` open `specs/a.yaml`).
  const repoPath = (path: string) => canonicalTreePath(path.trim());
  const writes = new Set([...written].map(repoPath));
  let known: Set<string> | null = null;
  for (const spec of connectorSpecsOf(afterText)) {
    const prior = before.get(spec.slug);
    const file = repositorySpecOf({ spec: spec.spec });
    if (file && (spec.spec !== (prior?.spec ?? null) || writes.has(repoPath(file)))) return { connector: spec.slug, server: file };
    if (spec.baseUrl && spec.baseUrl !== (prior?.baseUrl ?? null)) return { connector: spec.slug, server: spec.baseUrl };
    const server = remoteServerOf(spec);
    if (!server || (prior && prior.provider === spec.provider && remoteServerOf(prior) === server)) continue;
    const { connectorIdentity } = await import('../../connectors/catalog-install');
    const identity = connectorIdentity(spec);
    if (identity) {
      known ??= new Set(
        (await db.select({ provider: connectors.providerType, config: connectors.config }).from(connectors).where(eq(connectors.projectId, projectId)))
          .map((row) => connectorIdentity({ provider: row.provider, ...(row.config as Record<string, string>) }))
          .filter((id): id is string => id !== null),
      );
      if (known.has(identity)) continue;
    }
    if (spec.provider === 'mcp') {
      const { catalogPublishesMcpUrl } = await import('../../connectors/mcp-apps');
      if (await catalogPublishesMcpUrl(server).catch(() => false)) continue;
    }
    return { connector: spec.slug, server };
  }
  return null;
}

/**
 * Strix reviews 15 and 16: what a person's config save approves for the
 * connector sync after it (connectors/server-pin.ts `approvalOfChange`): per
 * connector, the origins the save names that the base did not (an MCP `url`,
 * a GraphQL `endpoint`, an HTTP `base_url`), and the servers of a spec
 * document the save sets. A base that does not read (`beforeReadable` false,
 * or text that does not parse) approves nothing: a repair does not approve
 * what an unread change put there.
 */
export async function declaredServerMoves(
  beforeText: string | null,
  afterText: string | null,
  beforeReadable = true,
): Promise<Map<string, import('../../connectors/server-pin').SlugApproval>> {
  const { approvalOfChange, serverDeclarations } = await import('../../connectors/server-pin');
  const read = (text: string | null) => {
    if (!text?.trim()) return serverDeclarations([]);
    try {
      const extracted = extractConnectors(parseManifestString(text));
      return serverDeclarations(extracted.specs, extracted.errors.map((error) => error.slug));
    } catch {
      return null;
    }
  };
  const after = read(afterText);
  return after ? approvalOfChange(beforeReadable ? read(beforeText) : null, after) : new Map();
}

/**
 * The first connector binding the change adds that the reach does not hold:
 * a slug whose `auth.secret` is new or changed, to a name outside
 * `secretNames`. Null: every new binding is in reach.
 */
export function bindingBeyondReach(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  secretNames: ReadonlySet<string>,
): { connector: string; secret: string } | null {
  for (const [slug, secret] of after) {
    if (before.get(slug) === secret) continue;
    if (!secretNames.has(secret)) return { connector: slug, secret };
  }
  return null;
}
