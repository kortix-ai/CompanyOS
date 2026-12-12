/**
 * With `path_access` on, an agent's connector access is its YAML (owner
 * decision M3, Drive-style Access Plan A7.4): the accounts it runs as are
 * `accounts.<slug>` and a built-in connector's rule set is
 * `policy_sets.<slug>` in `agents/<name>.yaml`, and the access sync writes
 * `agent_connector_access` from them (`reconcileAgentConnectorAccess`).
 * A rule change of the agent page and the Connectors view becomes a change
 * of that block, saved through `applyConfigChange` like every config write,
 * so the writer's level on the agent's file decides: manage saves it (M4,
 * AD13), a lower level makes it the writer's suggestion (a held change,
 * 202). The owner check of a private account (AD51, `account-owner.ts`)
 * applies unchanged.
 *
 * The input is the access route's (`connection_id`, `policy_set`,
 * `default`). The block names an account by its label, trimmed, and its
 * owner (AD42): an account whose trimmed label is empty, or names another
 * active account of the connector with the same owner (the database keeps
 * the untrimmed label unique: " Inbox" and "Inbox"), cannot be named, and
 * the write answers 409 {@link AGENT_ACCESS_IN_YAML_CODE}.
 */
import type { AgentConnectorAccessEntry } from '@kortix/db';
import { connectorConnections, connectors } from '@kortix/db';
import { AGENT_OWN_POLICY_SET_PREFIX, OWN_POLICY_SET_REF, agentOwnPolicySetName } from '@kortix/manifest-schema';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';
import { and, eq } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { ungivablePrivateAccounts, type ConfigWriterRef } from '../projects/surface';
import { canonicalConnectorAlias } from '../shared/connector-alias';
import { db } from '../shared/db';
import type { AgentAccessInput } from './agent-access';
import { connectorEntries } from './manifest-policies';
import { mutateProjectConnectorManifest } from './manifest-mutation';

/**
 * The 409 of an access write that YAML cannot express. Today one case: the
 * account's label (with its owner) names two active accounts of the
 * connector, and an agent's file names an account by its label (AD42).
 */
export const AGENT_ACCESS_IN_YAML_CODE = 'agent_access_in_yaml';

export type SetAgentAccessInYamlResult =
  | { ok: true; entries: AgentConnectorAccessEntry[] }
  | { ok: false; status: number; code?: string; error: string; body?: Record<string, unknown> };

type Table = Record<string, unknown>;

const tableOf = (value: unknown): Table | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Table) : null);

/** The key of `map` that names connector `slug` (either alias spelling), else null. */
function keyFor(map: Table, slug: string): string | null {
  const wanted = canonicalConnectorAlias(slug);
  return Object.keys(map).find((key) => canonicalConnectorAlias(key.trim()) === wanted) ?? null;
}

/** The account of one entry as the block names it: its label, and its owner when it is private. */
export interface NamedAccount {
  connectionId: string;
  label: string;
  /** The owner's user id of a private (member) account; null for a workspace account. */
  owner: string | null;
}

/**
 * Write the entries of one agent × connector into the agent's block (pure):
 * an account connector's `accounts.<slug>`, a built-in connector's
 * `policy_sets.<slug>`. `[]` removes the key, and an emptied map goes.
 * `@<agent>` is the agent's own inline set: `own` in an account entry; on a
 * built-in connector the inline table stays as written. A built-in
 * connector's `policy_set: null` removes `policy_sets.<slug>`, the inline
 * table included: the agent runs under the base rules again.
 */
export function writeAccessIntoBlock(
  block: Table,
  input: { agentName: string; slug: string; builtIn: boolean; entries: readonly AgentAccessInput[]; accounts: ReadonlyMap<string, NamedAccount> },
): void {
  const own = agentOwnPolicySetName(input.agentName);
  if (input.builtIn) {
    const sets = tableOf(block.policy_sets) ?? {};
    const key = keyFor(sets, input.slug);
    const set = input.entries[0]?.policy_set ?? null;
    if (set === own) return;
    if (key !== null) delete sets[key];
    if (set !== null) sets[key ?? input.slug] = set;
    if (Object.keys(sets).length > 0) block.policy_sets = sets;
    else delete block.policy_sets;
    return;
  }
  const accounts = tableOf(block.accounts) ?? {};
  const key = keyFor(accounts, input.slug);
  const marked = input.entries.findIndex((entry) => entry.default === true);
  const list = input.entries.map((entry, index) => {
    const account = input.accounts.get(entry.connection_id!)!;
    return {
      account: account.label,
      ...(account.owner ? { owner: account.owner } : {}),
      ...(entry.policy_set === null ? {} : { policy_set: entry.policy_set === own ? OWN_POLICY_SET_REF : entry.policy_set }),
      // As the input marks it (the first marked entry); none marked: the first is the default.
      ...(index === marked ? { default: true } : {}),
    };
  });
  if (key !== null) delete accounts[key];
  if (list.length > 0) accounts[key ?? input.slug] = list;
  if (Object.keys(accounts).length > 0) block.accounts = accounts;
  else delete block.accounts;
}

/** The set names connector `slug`'s manifest entry declares (`connectors[].policy_sets`). */
function declaredSets(manifest: { raw: Record<string, unknown> }, slug: string): Set<string> {
  const wanted = canonicalConnectorAlias(slug);
  const entry = connectorEntries(manifest).find((candidate) => typeof candidate?.slug === 'string' && canonicalConnectorAlias(candidate.slug.trim()) === wanted);
  return new Set(Object.keys(tableOf(entry?.policy_sets) ?? {}));
}

const fail = (status: number, code: string, error: string) => ({ ok: false as const, status, code, error, body: { error, code } });

/**
 * Set what agent `agentName` may do on connector `slug` in its YAML block
 * (see the header): the answers of `setAgentConnectorAccess` (404
 * `connector_not_found`, 400 `duplicate_account`, `invalid_account`,
 * `policy_set_missing`, `account_not_givable`, 404 `account_not_found`,
 * 403 `account_owner_only`), then the save's: saved (the entries, as the
 * access sync writes them), or the writer's suggestion (202, its body).
 * `giver`: who gives a private account (AD51), the person acting with
 * their full identity, or null (a credential that is not the person's own:
 * no private account is theirs to give); undefined for an agent session,
 * whose change the save holds for the account's owner.
 */
export async function setAgentConnectorAccessInYaml(input: {
  projectId: string;
  accountId: string;
  agentName: string;
  slug: string;
  entries: readonly AgentAccessInput[];
  writer: ConfigWriterRef;
  giver: { userId: string } | null | undefined;
}): Promise<SetAgentAccessInYamlResult> {
  const [connector] = await db
    .select({ connectorId: connectors.connectorId, slug: connectors.slug })
    .from(connectors)
    .where(and(eq(connectors.projectId, input.projectId), eq(connectors.slug, input.slug)))
    .limit(1);
  if (!connector) return fail(404, 'connector_not_found', `No connector "${input.slug}" in this workspace.`);
  const builtIn = isBuiltInConnector(connector.slug);
  const ids = input.entries.map((entry) => entry.connection_id);
  if (new Set(ids).size !== ids.length) return fail(400, 'duplicate_account', 'Each account appears once.');
  if (builtIn ? ids.some((id) => id !== null) || ids.length > 1 : ids.some((id) => id === null)) {
    return fail(
      400,
      'invalid_account',
      builtIn ? `${connector.slug} has no accounts: it acts as its caller. Send one entry with connection_id null.` : 'Each entry names an account (connection_id).',
    );
  }
  const named = new Map<string, NamedAccount>();
  if (ids.some(Boolean)) {
    const rows = await db
      .select({
        connectionId: connectorConnections.connectionId,
        ownerType: connectorConnections.ownerType,
        ownerId: connectorConnections.ownerId,
        label: connectorConnections.label,
        status: connectorConnections.status,
      })
      .from(connectorConnections)
      .where(and(eq(connectorConnections.projectId, input.projectId), eq(connectorConnections.connectorId, connector.connectorId)));
    for (const id of ids) {
      const account = rows.find((row) => row.connectionId === id);
      if (!account || account.status !== 'active') return fail(404, 'account_not_found', `No active ${connector.slug} account ${id}.`);
      if (account.ownerType === 'agent') return fail(400, 'account_not_givable', 'No caller can reach this account (its owner type is agent). Connect a workspace or personal account, then give that one.');
      const owner = account.ownerType === 'member' ? account.ownerId : null;
      const label = account.label.trim();
      // The access sync reads the first active account of that label and owner (`desiredAccessRows`): name only one.
      const twins = rows.filter((row) => row.status === 'active' && row.label.trim() === label && (owner ? row.ownerType === 'member' && row.ownerId === owner : row.ownerType === 'project'));
      if (!label || twins.length > 1) {
        return fail(
          409,
          AGENT_ACCESS_IN_YAML_CODE,
          label
            ? `Two ${connector.slug} accounts are named "${label}", and an agent's file names an account by its name. Rename one of them in the connector's Accounts, then give it again.`
            : `This ${connector.slug} account has no name, and an agent's file names an account by its name. Name it in the connector's Accounts, then give it again.`,
        );
      }
      named.set(id!, { connectionId: id!, label, owner });
    }
  }

  const own = agentOwnPolicySetName(input.agentName);
  const result = await mutateProjectConnectorManifest(
    input.projectId,
    input.accountId,
    `the access of agent ${input.agentName} on ${connector.slug} was being saved`,
    (manifest) => {
      const agents = tableOf(manifest.raw.agents);
      const block = agents ? tableOf(agents[input.agentName]) : null;
      if (!agents || !block) return fail(404, 'agent_not_found', `No agent "${input.agentName}" in kortix.yaml.`);
      // A set reference resolves only to a set the connector declares, or to the agent's own inline set (AD41).
      const declared = declaredSets(manifest, connector.slug);
      const inlineKey = keyFor(tableOf(block.policy_sets) ?? {}, connector.slug);
      const holdsOwn = inlineKey !== null && tableOf(tableOf(block.policy_sets)![inlineKey]) !== null;
      for (const entry of input.entries) {
        const set = entry.policy_set;
        if (set === null) continue;
        const resolves = set === own ? holdsOwn : !set.startsWith(AGENT_OWN_POLICY_SET_PREFIX) && declared.has(set);
        if (!resolves) return fail(400, 'policy_set_missing', `${connector.slug} has no rule set "${set}".`);
      }
      const before = structuredClone(block);
      writeAccessIntoBlock(block, { agentName: input.agentName, slug: connector.slug, builtIn, entries: input.entries, accounts: named });
      if (isDeepStrictEqual(before, block)) return { ok: true, commitMessage: null };
      // AD51: a private account the block gains, or whose rules or default change, needs its owner.
      if (input.giver !== undefined) {
        const ungivable = ungivablePrivateAccounts({ agents: { [input.agentName]: before } }, { agents: { [input.agentName]: block } }, input.giver);
        if (ungivable.length > 0) return fail(403, 'account_owner_only', 'Only the person who owns a private account can give it to an agent.');
      }
      return { ok: true, commitMessage: `chore: set the ${connector.slug} access of agent ${input.agentName}` };
    },
    connector.slug,
    input.writer,
  );
  if (!result.ok) return { ok: false, status: result.status, error: result.error, ...(result.body ? { body: result.body } : {}) };
  const marked = input.entries.findIndex((entry) => entry.default === true);
  const defaultIndex = input.entries.length === 0 ? -1 : marked >= 0 ? marked : 0;
  return {
    ok: true,
    entries: builtIn && input.entries[0]?.policy_set === null
      ? []
      : input.entries.map((entry, index) => ({ slug: connector.slug, connectionId: entry.connection_id, policySet: entry.policy_set, isDefault: index === defaultIndex })),
  };
}
