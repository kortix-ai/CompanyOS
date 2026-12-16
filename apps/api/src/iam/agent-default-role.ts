/**
 * Drive-style Access Plan AD86: every agent holds a workspace role, like a
 * person (guest, member, manager, admin or a custom role).
 *
 * `agent-default` ("Agent default") is the system role of an agent nobody
 * gave a role: it holds the actions of `AGENT_DEFAULT_CEILING` (migration
 * 20261216183116418_agent_default_role.sql), the reach an agent with no role
 * has always had. The engine reads it as that default, not as a bound role:
 * it does not activate the service account (`loadServiceAccountActivation`)
 * and is no project role (`resolvePrincipalUncached`). So an agent that holds
 * it decides every action as an agent with no role: the launcher cap of an
 * ungoverned session and the account-scope reach stay. No row and this row
 * mean the same; the row makes the role explicit and shows it in the picker.
 *
 * - A new agent with `path_access` on starts as `member` (`startNewAgentRole`),
 *   and a renamed one keeps its role (`moveAgentRoles`) when the writer may
 *   assign it (`writerMayChangeRolesOf`); else the old identity keeps it and
 *   the new name starts as a new agent. A name the base declares, a disabled
 *   agent too, is no new agent: its role stays. With the flag off, a new
 *   agent starts with no row, which reads as `agent-default`.
 * - `bindAgentDefaultRoles` (the `agent-role-backfill` worker job) writes the
 *   `agent-default` row for every agent that holds no role. It runs from new
 *   code, an hour after the worker starts, not from the migration: an older
 *   API replica reads any role row as a bound role (activated), and would
 *   have changed what those agents may do for the rollout minutes.
 */
import { sql } from 'drizzle-orm';
import { LEGACY_MY_KORTIX_AGENT_NAME, MY_KORTIX_AGENT_NAME, isMyKortixAgentName } from '@kortix/shared';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { invalidateIamCacheForUsers } from './cache-invalidation';

/** The key of the system role an agent holds when nobody gave it one. */
export const AGENT_DEFAULT_ROLE_KEY = 'agent-default';

/** Rows one backfill statement writes, at most. */
const BACKFILL_BATCH = 200;

/** Is `key` (a system role's key) the `agent-default` role? */
export function isAgentDefaultRoleKey(key: string | null | undefined): boolean {
  return key === AGENT_DEFAULT_ROLE_KEY;
}

/**
 * A new agent's role (AD86), where `path_access` is on: `member`, and only
 * that. The caller decides "new": an agent file a save adds, for a name the
 * config did not declare before, enabled or disabled (config-grant-upkeep.ts),
 * or a rename whose writer may not move the old roles. Its service account
 * may hold roles from an earlier agent of the same name: they go, as its
 * config grants do (T16). With the flag off nothing is written: the agent
 * holds no role, which reads as `agent-default` (the backfill writes that
 * row). My Kortix holds none: it acts within its person's reach. Never
 * throws: a failed write leaves the agent on the default ceiling, the reach a
 * new agent had before this change, and logs the error.
 */
export async function startNewAgentRole(args: { accountId: string; projectId: string; agentName: string; serviceAccountId: string }): Promise<void> {
  if (isMyKortixAgentName(args.agentName)) return;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        delete from kortix.role_assignments
         where account_id = ${args.accountId}
           and principal_type = 'service_account'
           and principal_id = ${args.serviceAccountId}
           and object_type is null`);
      await tx.execute(sql`
        insert into kortix.role_assignments
          (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
        select ${args.accountId}, 'service_account', ${args.serviceAccountId}, r.role_id, 'project', ${args.projectId}, 'system'
          from kortix.roles r
         where r.account_id is null and r.key = 'member' and r.scope_type = 'project'
        on conflict do nothing`);
    });
    invalidateIamCacheForUsers([args.serviceAccountId]);
  } catch (err) {
    logger.error('[agent-role] could not give a new agent the member role; it keeps the default ceiling', {
      projectId: args.projectId,
      agentName: args.agentName,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Whether an agent's service account holds a live role: an objectless row of
 * any role but `agent-default`, which reads as no role (the engine's
 * activation, `actor.ts`). A rename moves roles only from an identity that
 * holds one (config-grant-upkeep.ts); else the new name starts as member.
 */
export async function agentHoldsRole(accountId: string, serviceAccountId: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    select 1 as held
      from kortix.role_assignments ra
      join kortix.roles r on r.role_id = ra.role_id
     where ra.account_id = ${accountId}
       and ra.principal_type = 'service_account'
       and ra.principal_id = ${serviceAccountId}
       and ra.object_type is null
       and (ra.expires_at is null or ra.expires_at > now())
       and not (r.account_id is null and r.key = ${AGENT_DEFAULT_ROLE_KEY})
     limit 1`)) as unknown as Array<{ held: number }>;
  return rows.length > 0;
}

/**
 * A renamed agent keeps its role (AD86), where `path_access` is on: the roles
 * of the old name's service account (`from`) replace those of the new name's
 * (`to`, a name the base did not declare). Otherwise a rename would drop a
 * role and read as `agent-default`, a wider reach, for anyone who may rename
 * the file. The caller moves them only when `from` holds a role
 * (`agentHoldsRole`) and the writer may change the rows of both identities
 * (`writerMayChangeRolesOf`): renaming an agent never hands a custom role or a
 * `manager` row to a name the writer picked. Object grants are no role and
 * stay (config-grant-upkeep.ts moves those). Never throws; a failure is logged.
 */
export async function moveAgentRoles(args: { accountId: string; projectId: string; from: string | null; to: string }): Promise<void> {
  if (args.from === args.to) return;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        delete from kortix.role_assignments
         where account_id = ${args.accountId}
           and principal_type = 'service_account'
           and principal_id = ${args.to}
           and object_type is null`);
      if (!args.from) return;
      await tx.execute(sql`
        update kortix.role_assignments
           set principal_id = ${args.to}, updated_at = now()
         where account_id = ${args.accountId}
           and principal_type = 'service_account'
           and principal_id = ${args.from}
           and object_type is null`);
    });
    invalidateIamCacheForUsers(args.from ? [args.from, args.to] : [args.to]);
  } catch (err) {
    logger.error('[agent-role] could not move a renamed agent\'s roles', {
      projectId: args.projectId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * One pass of the AD86 backfill: binds `agent-default` at project scope to
 * every active agent service account (a kortix.yaml agent, not My Kortix, not
 * a bot) that holds no live role. An object grant (a secret, a folder, a
 * config path shared with it) is no role. Batched, idempotent. Returns the
 * number of rows written.
 */
export async function bindAgentDefaultRoles(): Promise<number> {
  let written = 0;
  for (;;) {
    const rows = (await db.execute(sql`
      insert into kortix.role_assignments
        (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select sa.account_id, 'service_account', sa.service_account_id, r.role_id, 'project', sa.project_id, 'system'
        from kortix.service_accounts sa
        join kortix.roles r
          on r.account_id is null and r.key = ${AGENT_DEFAULT_ROLE_KEY} and r.scope_type = 'project'
       where sa.agent_name is not null
         and sa.agent_name not in (${MY_KORTIX_AGENT_NAME}, ${LEGACY_MY_KORTIX_AGENT_NAME})
         and sa.project_id is not null
         and sa.status = 'active'
         and not exists (
           select 1 from kortix.role_assignments ra
            where ra.account_id = sa.account_id
              and ra.principal_type = 'service_account'
              and ra.principal_id = sa.service_account_id
              and ra.object_type is null
              -- An expired agent-default row still counts: the insert would conflict with it.
              and (ra.expires_at is null or ra.expires_at > now() or ra.role_id = r.role_id)
         )
       limit ${BACKFILL_BATCH}
      on conflict do nothing
      returning principal_id
    `)) as unknown as Array<{ principal_id: string }>;
    if (rows.length === 0) return written;
    written += rows.length;
    invalidateIamCacheForUsers(rows.map((row) => row.principal_id));
  }
}
