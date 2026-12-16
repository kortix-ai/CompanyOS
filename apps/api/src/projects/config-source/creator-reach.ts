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
import { and, eq, isNull } from 'drizzle-orm';
import { CREATOR_PROVIDERS } from '../../connectors/creator-providers';
import type { AgentGrant } from '@kortix/db';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { db } from '../../shared/db';
import { parseManifestString } from '../manifest-io';
import { extractConnectors } from '../connectors';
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

/**
 * The first connector the change adds, or moves to another provider, whose
 * provider a connector creator may not add ({@link CREATOR_PROVIDERS}: not
 * `channel`, `app` or `computer`). Null: every new provider is a creator's.
 * Strix review 4: the connector route refuses these; a config save must too.
 */
export function providerBeyondReach(beforeText: string | null, afterText: string | null): { connector: string; provider: string } | null {
  const before = new Map(connectorSpecsOf(beforeText).map((spec) => [spec.slug, spec.provider]));
  for (const spec of connectorSpecsOf(afterText)) {
    if (before.get(spec.slug) === spec.provider) continue;
    if (!CREATOR_PROVIDERS.has(spec.provider)) return { connector: spec.slug, provider: spec.provider };
  }
  return null;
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
