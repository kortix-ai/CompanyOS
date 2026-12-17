/**
 * Drive-style Access Plan AD86 against a real database: every agent holds a
 * workspace role, like a person.
 *
 * - The `agent-default` system role holds exactly `AGENT_DEFAULT_CEILING`.
 * - The backfill (`bindAgentDefaultRoles`, the `agent-role-backfill` job)
 *   gives it to every agent with no role, and to nobody else, once.
 * - Nothing changes: every agent decides every catalog action as before the
 *   backfill (a governed list, a governed `all`, an ungoverned session a
 *   person drives, an ungoverned run nobody drives), and stays unactivated.
 * - With `path_access` on, a new agent file's agent starts as `member` (an
 *   earlier role of its name goes), and a renamed agent keeps its role when
 *   the writer may assign it. A name the base declares disabled is no new
 *   agent. With it off, a new agent holds no role.
 * - No agent holds an account role (`admin`, `owner`: 400); a project role
 *   binds and is its ceiling.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { db, hasDatabase } from '../shared/db';
import { config } from '../config';
import { authorize, clearAuthorizeCaches } from '../iam/authorize';
import { actorForToken, actorForUser } from '../iam/actor';
import { AGENT_DEFAULT_CEILING } from '../iam/agent-principal';
import { AGENT_DEFAULT_ROLE_KEY, bindAgentDefaultRoles } from '../iam/agent-default-role';
import { assignRole, writerMayChangeRolesOf } from '../iam/assignments';
import type { Actor } from '../iam/actor';
import { loadPermissionCatalog } from '../iam/catalog';
import { VALID_ACTIONS } from '../iam/actions';
import { AgentGrantMap } from '../iam/agent-grant-map';
import { keepConfigGrantsInLine } from '../projects/config-source/config-grant-upkeep';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { insertIntoView } from './helpers/compat-views';
import { accountMembers, projectMembers } from '@kortix/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const FLAG_PROJECT_ACCOUNT = crypto.randomUUID();
const FLAG_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const LAUNCHER = crypto.randomUUID();
/** The owner and a project manager of the flagged workspace's account. */
const FLAG_OWNER = crypto.randomUUID();
const FLAG_MANAGER = crypto.randomUUID();

/** The agents of the workspace: each one's service account and session token. */
const AGENTS = {
  lister: { grant: { agent: 'lister', permissions: ['project.trigger.create', 'member.invite', 'project.file.read'], connectors: 'all' } },
  everything: { grant: { agent: 'everything', permissions: 'all', connectors: 'all' } },
  ungoverned: { grant: null },
  unattended: { grant: null },
} as const;
type AgentName = keyof typeof AGENTS;
const sa: Record<string, string> = {};
const tokens: Record<string, { tokenId: string; userId: string; sessionId: string }> = {};

async function raw(text: ReturnType<typeof sql>): Promise<Array<Record<string, unknown>>> {
  const result = await db.execute(text);
  return ((result as unknown as { rows?: unknown[] }).rows ?? (result as unknown as unknown[])) as Array<Record<string, unknown>>;
}

async function insertServiceAccount(accountId: string, projectId: string | null, agentName: string | null): Promise<string> {
  const id = crypto.randomUUID();
  await raw(sql`insert into kortix.service_accounts (service_account_id, account_id, name, secret_hash, public_prefix, project_id, agent_name)
                values (${id}, ${accountId}, ${`sa-${id.slice(0, 8)}`}, ${`h-${id}`}, ${`kortix_sa_${id.slice(0, 6)}`}, ${projectId}, ${agentName})`);
  return id;
}

async function rolesOf(serviceAccountId: string): Promise<string[]> {
  const rows = await raw(sql`select r.key from kortix.role_assignments ra join kortix.roles r on r.role_id = ra.role_id
                             where ra.principal_type = 'service_account' and ra.principal_id = ${serviceAccountId}::uuid and ra.object_type is null
                             order by r.key`);
  return rows.map((row) => String(row.key));
}

/** Every catalog action, decided for one agent's session token: `action → allowed`. */
async function verdicts(name: AgentName): Promise<Record<string, boolean>> {
  const catalog = await loadPermissionCatalog();
  const token = tokens[name]!;
  const actor = await actorForToken(token.userId, ACCOUNT, token.tokenId, { sessionId: token.sessionId });
  const out: Record<string, boolean> = {};
  for (const action of [...VALID_ACTIONS].sort()) {
    const scope = catalog.byAction.get(action)?.scopeType ?? 'project';
    const verdict = await authorize(actor, action, scope === 'account' ? { type: 'account' } : { type: 'project', id: PROJECT });
    out[action] = verdict.allowed;
  }
  return out;
}

async function activated(name: AgentName): Promise<boolean> {
  const token = tokens[name]!;
  const actor = await actorForToken(token.userId, ACCOUNT, token.tokenId, { sessionId: token.sessionId });
  return actor.credential.kind === 'agent_session' && actor.credential.activated;
}

/**
 * A save's grant upkeep in `projectId`: `added`/`removed` agent files, the enabled agents before and after,
 * the names the base declares disabled (`disabledBefore`), and who saved it (`writer`; none: Kortix itself).
 */
async function saveAgents(
  projectId: string,
  accountId: string,
  on: boolean,
  change: { added: string[]; removed?: string[]; before: string[]; after: string[]; disabledBefore?: string[]; writer?: Actor },
) {
  const grants = (names: string[]) => new AgentGrantMap(names.map((agent) => [agent, { agent, permissions: 'all', connectors: 'all' }]), { governed: true, defaultGrant: null });
  const declared = new Set([...change.before, ...(change.disabledBefore ?? [])]);
  const writer = change.writer;
  await keepConfigGrantsInLine({
    project: { accountId, projectId, metadata: {} },
    root: 'kortix.yaml',
    added: change.added.map((name) => `agents/${name}.yaml`),
    removed: (change.removed ?? []).map((name) => `agents/${name}.yaml`),
    exists: async () => false,
    topEntries: async () => [],
    grantsBefore: grants(change.before),
    grantsAfter: grants(change.after),
    creator: null,
    seeded: false,
    on,
    mayShare: null,
    sharesAllFiles: null,
    declaredBefore: (name) => declared.has(name),
    mayChangeRoles: writer ? (ids) => writerMayChangeRolesOf(writer, accountId, ids) : null,
  });
}

const saved = { platinum: config.PLATINUM_API_KEY, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };

beforeAll(async () => {
  if (!hasDatabase) return;
  // `path_access` builds on `config_volume`, which is available with a Platinum key.
  config.PLATINUM_API_KEY = 'pt_synthetic_agent_default_role';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await raw(sql`insert into kortix.accounts (account_id, name) values (${ACCOUNT}, 'agent-default-role'), (${FLAG_PROJECT_ACCOUNT}, 'agent-default-role-flag')`);
  await raw(sql`insert into kortix.projects (project_id, account_id, name, repo_url, metadata)
                values (${PROJECT}, ${ACCOUNT}, 'p', 'https://example.invalid/p.git', '{}'::jsonb),
                       (${FLAG_PROJECT}, ${FLAG_PROJECT_ACCOUNT}, 'f', 'https://example.invalid/f.git',
                        '{"experimental":{"config_volume":true,"path_access":true}}'::jsonb)`);
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner', isSuperAdmin: false },
    { userId: LAUNCHER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, accountMembers, [
    { userId: FLAG_OWNER, accountId: FLAG_PROJECT_ACCOUNT, accountRole: 'owner', isSuperAdmin: false },
    { userId: FLAG_MANAGER, accountId: FLAG_PROJECT_ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: LAUNCHER, projectRole: 'member' },
    { accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, userId: FLAG_MANAGER, projectRole: 'manager' },
  ]);
  for (const name of Object.keys(AGENTS) as AgentName[]) {
    sa[name] = await insertServiceAccount(ACCOUNT, PROJECT, name);
    const tokenId = crypto.randomUUID();
    const sessionId = `sess-${name}`;
    // A person drives `ungoverned`; nobody drives `unattended` (its token's user is its service account).
    const userId = name === 'unattended' ? sa[name]! : LAUNCHER;
    const grant = AGENTS[name].grant;
    await raw(sql`insert into kortix.account_tokens
                    (token_id, account_id, user_id, name, public_key, secret_key_hash, project_id, session_id, agent_grant, service_account_id)
                  values (${tokenId}, ${ACCOUNT}, ${userId}, ${name}, ${`pk-${tokenId}`}, ${`sk-${tokenId}`}, ${PROJECT}, ${sessionId},
                          ${grant === null ? null : JSON.stringify(grant)}::jsonb, ${sa[name]!})`);
    tokens[name] = { tokenId, userId, sessionId };
  }
  // Not agents with no role: My Kortix, a bot (no agent name), an agent already a member.
  sa.myKortix = await insertServiceAccount(ACCOUNT, PROJECT, MY_KORTIX_AGENT_NAME);
  sa.bot = await insertServiceAccount(ACCOUNT, null, null);
  sa.member = await insertServiceAccount(ACCOUNT, PROJECT, 'member-agent');
  await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                select ${ACCOUNT}, 'service_account', ${sa.member}, role_id, 'project', ${PROJECT}
                  from kortix.roles where account_id is null and key = 'member' and scope_type = 'project'`);
  clearAuthorizeCaches();
});

afterAll(async () => {
  config.PLATINUM_API_KEY = saved.platinum;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  if (!hasDatabase) return;
  await raw(sql`delete from kortix.role_assignments where account_id in (${ACCOUNT}, ${FLAG_PROJECT_ACCOUNT})`);
  await raw(sql`delete from kortix.projects where account_id in (${ACCOUNT}, ${FLAG_PROJECT_ACCOUNT})`);
  await raw(sql`delete from kortix.accounts where account_id in (${ACCOUNT}, ${FLAG_PROJECT_ACCOUNT})`);
});

describe.if(hasDatabase)('AD86: the agent-default role', () => {
  test('the role is a project-scope system role that holds exactly AGENT_DEFAULT_CEILING', async () => {
    const rows = await raw(sql`select r.name, r.scope_type, r.is_system, rp.action from kortix.roles r
                               join kortix.role_permissions rp on rp.role_id = r.role_id
                               where r.account_id is null and r.key = ${AGENT_DEFAULT_ROLE_KEY}`);
    expect(new Set(rows.map((row) => row.name))).toEqual(new Set(['Agent default']));
    expect(new Set(rows.map((row) => row.scope_type))).toEqual(new Set(['project']));
    expect(rows.every((row) => row.is_system === true)).toBe(true);
    expect(new Set(rows.map((row) => String(row.action)))).toEqual(new Set(AGENT_DEFAULT_CEILING));
  });

  test('the backfill gives every agent with no role the agent-default role, and nothing else changes', async () => {
    const names = Object.keys(AGENTS) as AgentName[];
    const before: Record<string, Record<string, boolean>> = {};
    for (const name of names) {
      expect(await rolesOf(sa[name]!)).toEqual([]);
      expect(await activated(name)).toBe(false);
      before[name] = await verdicts(name);
    }
    // The fixture tells the four agents apart: a list, all, a person's reach, the default ceiling.
    expect(before.lister!['project.trigger.create']).toBe(true);
    expect(before.lister!['project.secret.write']).toBe(false);
    expect(before.everything!['project.secret.write']).toBe(true);
    expect(before.ungoverned!['project.members.manage']).toBe(false);
    expect(before.unattended!['project.members.manage']).toBe(true);

    // At least the 4 agents here; the shared database may hold more with no role.
    expect(await bindAgentDefaultRoles()).toBeGreaterThanOrEqual(4);
    clearAuthorizeCaches();

    for (const name of names) {
      expect(await rolesOf(sa[name]!)).toEqual([AGENT_DEFAULT_ROLE_KEY]);
      expect(await activated(name)).toBe(false);
      expect(await verdicts(name)).toEqual(before[name]!);
    }
    expect(await rolesOf(sa.myKortix!)).toEqual([]);
    expect(await rolesOf(sa.bot!)).toEqual([]);
    expect(await rolesOf(sa.member!)).toEqual(['member']);
  });

  test('a second pass writes nothing for these agents', async () => {
    await bindAgentDefaultRoles();
    for (const name of Object.keys(AGENTS) as AgentName[]) expect(await rolesOf(sa[name]!)).toEqual([AGENT_DEFAULT_ROLE_KEY]);
  });

  test('path_access on: a new agent file starts its agent as member, and only member', async () => {
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['fresh'], before: [], after: ['fresh'] });
    const fresh = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'fresh' });
    expect(await rolesOf(fresh)).toEqual(['member']);
    // A name used again: the service account of the name still holds an earlier agent's admin role. It goes.
    const again = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'again' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${again}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['again'], before: ['fresh'], after: ['fresh', 'again'] });
    expect(await rolesOf(again)).toEqual(['member']);
    // An agent the config declared before (it moved into its own file) is no new agent: its role stays.
    const moved = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'moved' });
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['moved'], before: ['moved'], after: ['moved'] });
    expect(await rolesOf(moved)).toEqual([]);
  });

  test('path_access on: a renamed agent keeps its role; the new name holds no earlier role', async () => {
    const scout = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'scout' });
    const ranger = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'ranger' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${scout}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project'`);
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${ranger}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['ranger'], removed: ['scout'], before: ['scout'], after: ['ranger'] });
    expect([await rolesOf(ranger), await rolesOf(scout)]).toEqual([['manager'], []]);
  });

  test('path_access on: an agent the base declares disabled is no new agent, so its own file keeps its role', async () => {
    const sleeper = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'sleeper' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${sleeper}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, {
      added: ['sleeper'], before: [], disabledBefore: ['sleeper'], after: ['sleeper'], writer: actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT),
    });
    expect(await rolesOf(sleeper)).toEqual(['admin']);
  });

  test('path_access on: a rename moves a role only for a writer who may assign it; otherwise the new name starts as member', async () => {
    const chief = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'chief' });
    const deputy = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'deputy' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${chief}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    // A project manager may not assign the account admin role (member.update): the role stays where an administrator put it.
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, {
      added: ['deputy'], removed: ['chief'], before: ['chief'], after: ['deputy'], writer: actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT),
    });
    expect([await rolesOf(deputy), await rolesOf(chief)]).toEqual([['member'], ['admin']]);
    // The owner may: their rename moves it.
    const captain = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'captain' });
    const major = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'major' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${captain}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, {
      added: ['major'], removed: ['captain'], before: ['captain'], after: ['major'], writer: actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT),
    });
    expect([await rolesOf(major), await rolesOf(captain)]).toEqual([['admin'], []]);
  });

  test('path_access on: a role a writer may not change never moves or goes, on a new name or on a rename target', async () => {
    const adminRow = (id: string) => raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${id}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    const manager = actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT);
    // A name used again whose identity holds a role the project manager may not assign: it stays, nothing is added.
    const veteran = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'veteran' });
    await adminRow(veteran);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['veteran'], before: [], after: ['veteran'], writer: manager });
    expect(await rolesOf(veteran)).toEqual(['admin']);
    // The owner may: the earlier role goes and the agent starts as member.
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['veteran'], before: [], after: ['veteran'], writer: actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT) });
    expect(await rolesOf(veteran)).toEqual(['member']);
    // A rename onto a name whose identity holds such a role: neither identity's roles change.
    const scout = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'pathfinder' });
    const target = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'trailblazer' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${scout}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = 'member' and scope_type = 'project'`);
    await adminRow(target);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, {
      added: ['trailblazer'], removed: ['pathfinder'], before: ['pathfinder'], after: ['trailblazer'], writer: manager,
    });
    expect([await rolesOf(target), await rolesOf(scout)]).toEqual([['admin'], ['member']]);
  });

  test('path_access on: a rename of an agent that holds no role starts the new name as member, for any writer', async () => {
    const manager = actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT);
    // An identity with no role row reads as the agent default (every action an agent may hold): no role moves, the new name starts as member.
    await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'wanderer' });
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['nomad'], removed: ['wanderer'], before: ['wanderer'], after: ['nomad'], writer: manager });
    const nomad = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'nomad' });
    expect(await rolesOf(nomad)).toEqual(['member']);
    // The same for an agent that never had an identity.
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['drifter'], removed: ['ghost'], before: ['ghost'], after: ['drifter'], writer: manager });
    const drifter = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'drifter' });
    expect(await rolesOf(drifter)).toEqual(['member']);
  });

  test('path_access on: a save by an agent session gives a new agent member, never moves or drops a role, and starts a renamed one as member', async () => {
    const author = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'author' });
    const agentWriter: Actor = { userId: author, accountId: FLAG_PROJECT_ACCOUNT, credential: { kind: 'service_account', serviceAccountId: author }, ctx: {} };
    const projectRole = (id: string, key: string) => raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${id}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = ${key} and scope_type = 'project'`);
    // A new agent: member, a narrower reach than no role.
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['recruit'], before: [], after: ['recruit'], writer: agentWriter });
    const recruit = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'recruit' });
    expect(await rolesOf(recruit)).toEqual(['member']);
    // An identity that holds only agent-default (no role): member.
    const intern = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'intern' });
    await projectRole(intern, AGENT_DEFAULT_ROLE_KEY);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['intern'], before: [], after: ['intern'], writer: agentWriter });
    expect(await rolesOf(intern)).toEqual(['member']);
    // A name used again whose identity holds a role: it stays, nothing is added.
    const elder = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'elder' });
    await projectRole(elder, 'manager');
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['elder'], before: [], after: ['elder'], writer: agentWriter });
    expect(await rolesOf(elder)).toEqual(['manager']);
    // A rename: the old identity keeps its role, the new name starts as member.
    const before = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'herald' });
    await projectRole(before, 'manager');
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['crier'], removed: ['herald'], before: ['herald'], after: ['crier'], writer: agentWriter });
    const crier = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'crier' });
    expect([await rolesOf(crier), await rolesOf(before)]).toEqual([['member'], ['manager']]);
  });

  test('path_access off: a new agent holds no role, which reads as agent-default', async () => {
    await saveAgents(PROJECT, ACCOUNT, false, { added: ['fresh'], before: [], after: ['fresh'] });
    const fresh = await ensureAgentServiceAccount({ accountId: ACCOUNT, projectId: PROJECT, agentName: 'fresh' });
    expect(await rolesOf(fresh)).toEqual([]);
  });

  test('no agent holds an account role: admin and owner are refused (400); a project role binds and is its ceiling', async () => {
    const owner = actorForUser(OWNER, ACCOUNT);
    // An account role makes its holder an account member (the engine's member branch): only a person holds one.
    for (const roleKey of ['admin', 'owner']) {
      await expect(assignRole(owner, ACCOUNT, { principal: { type: 'service_account', id: sa.lister! }, roleKey, scope: { type: 'account' } })).rejects.toMatchObject({ status: 400 });
    }
    clearAuthorizeCaches();
    expect(await activated('lister')).toBe(false);
    // A member-role agent whose list holds everything is refused an account administration action.
    await assignRole(owner, ACCOUNT, { principal: { type: 'service_account', id: sa.everything! }, roleKey: 'member', scope: { type: 'project', id: PROJECT } });
    clearAuthorizeCaches();
    const member = await verdicts('everything');
    expect(member['member.invite']).toBe(false);
    expect(member['project.session.start']).toBe(true);
    await expect(assignRole(owner, ACCOUNT, { principal: { type: 'service_account', id: sa.bot! }, roleKey: 'admin', scope: { type: 'account' } })).rejects.toMatchObject({ status: 400 });
  });

  test('an account role row a service account holds anyway (written outside IAM) makes it no account member: no session of it inherits account administration', async () => {
    for (const name of ['ungoverned', 'unattended', 'lister'] as const) {
      await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                    select ${ACCOUNT}, 'service_account', ${sa[name]!}, role_id, 'account'
                      from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    }
    clearAuthorizeCaches();
    try {
      // A person drives `ungoverned`, nobody drives `unattended`, `lister`'s list names member.invite.
      for (const name of ['ungoverned', 'unattended', 'lister'] as const) {
        const answers = await verdicts(name);
        expect({ name, invite: answers['member.invite'], update: answers['member.update'] }).toEqual({ name, invite: false, update: false });
      }
    } finally {
      await raw(sql`delete from kortix.role_assignments ra using kortix.roles r
                     where ra.role_id = r.role_id and r.key = 'admin' and ra.scope_type = 'account'
                       and ra.principal_id in (${sa.ungoverned!}, ${sa.unattended!}, ${sa.lister!})`);
      clearAuthorizeCaches();
    }
  });
});
