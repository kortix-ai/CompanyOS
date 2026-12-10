/**
 * `agent_profiles` (v1, flag `kortix_bot`): what the platform keeps about one
 * agent and the agent may never write itself (kortix.yaml is
 * agent-writable): the Personal Bot's owner, its own Drive folder switch and
 * its capability list. A missing row means the defaults: no owner, Drive
 * folder on, no per-agent capability list (`capabilities` null).
 */
import { BOT_CAPABILITIES, type BotCapability } from '@kortix/api-contract';
import { agentProfiles } from '@kortix/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { AGENT_CAPABILITY_FLAGS } from '../../../connectors/kortix-agent/agent-capabilities';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { db } from '../../../shared/db';

export interface AgentProfile {
  ownerUserId: string | null;
  driveEnabled: boolean;
  /** Null: no per-agent list (every capability whose workspace flag is on). */
  capabilities: string[] | null;
  /** Null when no row exists. */
  createdAt: Date | null;
  updatedAt: Date | null;
}

export const DEFAULT_AGENT_PROFILE: AgentProfile = { ownerUserId: null, driveEnabled: true, capabilities: null, createdAt: null, updatedAt: null };

/** The profiles of `agentNames` in one query; a missing row is {@link DEFAULT_AGENT_PROFILE}. */
export async function loadAgentProfiles(projectId: string, agentNames: readonly string[]): Promise<Map<string, AgentProfile>> {
  const profiles = new Map<string, AgentProfile>();
  if (agentNames.length === 0) return profiles;
  const rows = await db
    .select({
      agentName: agentProfiles.agentName,
      ownerUserId: agentProfiles.ownerUserId,
      driveEnabled: agentProfiles.driveEnabled,
      capabilities: agentProfiles.capabilities,
      createdAt: agentProfiles.createdAt,
      updatedAt: agentProfiles.updatedAt,
    })
    .from(agentProfiles)
    .where(and(eq(agentProfiles.projectId, projectId), inArray(agentProfiles.agentName, [...agentNames])));
  for (const row of rows) {
    profiles.set(row.agentName, {
      ownerUserId: row.ownerUserId,
      driveEnabled: row.driveEnabled,
      capabilities: Array.isArray(row.capabilities) ? row.capabilities.filter((value): value is string => typeof value === 'string') : null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }
  return profiles;
}

export function profileOf(profiles: ReadonlyMap<string, AgentProfile>, agentName: string): AgentProfile {
  return profiles.get(agentName) ?? DEFAULT_AGENT_PROFILE;
}

/**
 * Write the profile switches given (`driveEnabled`, `capabilities`), keeping
 * the others. Creates the row with the defaults for any switch not given.
 * The owner is written only at create (`insertBotProfile`).
 */
export async function upsertAgentProfileSwitches(
  projectId: string,
  agentName: string,
  input: { driveEnabled?: boolean; capabilities?: string[] },
): Promise<void> {
  if (input.driveEnabled === undefined && input.capabilities === undefined) return;
  const set: Partial<typeof agentProfiles.$inferInsert> = { updatedAt: new Date() };
  if (input.driveEnabled !== undefined) set.driveEnabled = input.driveEnabled;
  if (input.capabilities !== undefined) set.capabilities = [...input.capabilities];
  await db
    .insert(agentProfiles)
    .values({
      projectId,
      agentName,
      driveEnabled: input.driveEnabled ?? true,
      // No row before this write: no per-agent list unless this write sets one.
      capabilities: input.capabilities === undefined ? null : [...input.capabilities],
    })
    .onConflictDoUpdate({ target: [agentProfiles.projectId, agentProfiles.agentName], set });
}

/**
 * Reserve the profile of a Bot being created, before its agent block is
 * written: its owner (Personal; null for Team), Drive folder on, an empty
 * capability list. The agent never exists without its owner or with every
 * workspace capability. A row in that same create-time shape is taken over
 * only when it has no owner or names this owner (an earlier failed create);
 * any other row is kept: a stale create never narrows or re-owns another
 * agent's profile.
 */
export async function reserveBotProfile(projectId: string, agentName: string, ownerUserId: string | null): Promise<void> {
  await db
    .insert(agentProfiles)
    .values({ projectId, agentName, ownerUserId, driveEnabled: true, capabilities: [] })
    .onConflictDoUpdate({
      target: [agentProfiles.projectId, agentProfiles.agentName],
      set: { ownerUserId, updatedAt: new Date() },
      setWhere: and(
        sql`${agentProfiles.capabilities} = '[]'::jsonb`,
        eq(agentProfiles.driveEnabled, true),
        ownerUserId === null ? isNull(agentProfiles.ownerUserId) : sql`(${agentProfiles.ownerUserId} is null or ${agentProfiles.ownerUserId} = ${ownerUserId}::uuid)`,
      ),
    });
}

/**
 * The profile of a Bot created in the Bots area: its owner (Personal; null
 * for Team), Drive folder on, and an empty capability list (D11: a new Bot
 * starts with none). A row left by an earlier agent of the same name is
 * replaced: the new agent is a new Bot.
 */
export async function insertBotProfile(projectId: string, agentName: string, ownerUserId: string | null): Promise<void> {
  await db
    .insert(agentProfiles)
    .values({ projectId, agentName, ownerUserId, driveEnabled: true, capabilities: [] })
    .onConflictDoUpdate({
      target: [agentProfiles.projectId, agentProfiles.agentName],
      set: { ownerUserId, driveEnabled: true, capabilities: sql`'[]'::jsonb`, updatedAt: new Date() },
    });
}

/**
 * The capability list to store when a person sends `input` (the full list the
 * Capabilities switches show: capabilities whose workspace flag is on). A
 * capability of the stored list whose workspace flag is off now is not shown,
 * so it is kept: `input ∪ (stored ∩ flag off)`, in `BOT_CAPABILITIES` order.
 * A null stored list (no per-agent list) allows every capability, so it keeps
 * every capability whose flag is off: the first save never takes away one the
 * person could not see. Pure.
 */
export function capabilityListToStore(metadata: unknown, input: readonly string[], stored: readonly string[] | null): BotCapability[] {
  const hidden = (stored ?? BOT_CAPABILITIES).filter((capability) => {
    const flag = AGENT_CAPABILITY_FLAGS[capability as BotCapability];
    return flag !== undefined && !resolveFeatureFlag(metadata, flag);
  });
  return BOT_CAPABILITIES.filter((capability) => input.includes(capability) || hidden.includes(capability));
}

/**
 * Name `ownerUserId` the owner of agent `agentName` when the profile has no
 * owner (a Team Bot made Personal). Creates the row with the defaults when
 * none exists. An owner already set is kept.
 */
export async function setAgentProfileOwnerIfNone(projectId: string, agentName: string, ownerUserId: string): Promise<void> {
  await db
    .insert(agentProfiles)
    .values({ projectId, agentName, ownerUserId, driveEnabled: true, capabilities: null })
    .onConflictDoUpdate({
      target: [agentProfiles.projectId, agentProfiles.agentName],
      set: { ownerUserId, updatedAt: new Date() },
      setWhere: isNull(agentProfiles.ownerUserId),
    });
}
