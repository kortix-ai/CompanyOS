// A synthetic account and project with no grant row, and one member of each
// tier the agent and skill scope tells apart: the account owner (OWNER), a
// project manager (MANAGER), a project member (PLAIN), and a project member
// with a custom project role that adds `project.file.read` (READER). PLAIN and
// READER are member-tier: IAM closes every agent with no grant row to them.
import { eq, sql } from 'drizzle-orm';
import { accountMembers, accounts, projectMembers, projects } from '@kortix/db';
import { db } from '../../shared/db';
import { app } from '../../index';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { createAccountToken } from '../../repositories/account-tokens';
import { insertIntoView } from './compat-views';

export type Who = 'OWNER' | 'MANAGER' | 'PLAIN' | 'READER';

export interface MemberTierWorkspace {
  accountId: string;
  projectId: string;
  users: Record<Who, string>;
  jsonAs: (who: Who, path: string) => Promise<{ status: number; body: any }>;
  /** Deletes the custom role, the tokens, the project and the account. */
  remove: () => Promise<void>;
}

/** The workspace on the git upstream `repoUrl` (default branch `main`, manifest `kortix.yaml`), and a token for each principal. */
export async function memberTierWorkspace(label: string, repoUrl: string): Promise<MemberTierWorkspace> {
  const accountId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const roleId = crypto.randomUUID();
  const users: Record<Who, string> = { OWNER: crypto.randomUUID(), MANAGER: crypto.randomUUID(), PLAIN: crypto.randomUUID(), READER: crypto.randomUUID() };
  await db.insert(accounts).values({ accountId, name: label });
  await db.insert(projects).values({ projectId, accountId, name: label, repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml', metadata: {} });
  await insertIntoView(db, accountMembers, (Object.keys(users) as Who[]).map((who) => ({ userId: users[who], accountId, accountRole: who === 'OWNER' ? 'owner' : 'member', isSuperAdmin: false })));
  await insertIntoView(db, projectMembers, [
    { accountId, projectId, userId: users.OWNER, projectRole: 'manager' },
    { accountId, projectId, userId: users.MANAGER, projectRole: 'manager' },
    { accountId, projectId, userId: users.PLAIN, projectRole: 'member' },
    { accountId, projectId, userId: users.READER, projectRole: 'member' },
  ]);
  // READER: a custom project role that adds only `project.file.read`.
  await db.execute(sql`insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system) values (${roleId}, ${accountId}, ${`file-reader-${roleId.slice(0, 8)}`}, 'File reader', 'project', false)`);
  await db.execute(sql`insert into kortix.role_permissions (role_id, action) values (${roleId}, 'project.file.read')`);
  await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id) values (${accountId}, 'user', ${users.READER}, ${roleId}, 'project', ${projectId})`);
  clearAuthorizeCaches();
  const secrets = {} as Record<Who, string>;
  for (const who of Object.keys(users) as Who[]) {
    secrets[who] = (await createAccountToken({ accountId, userId: users[who], projectId, name: `${label}-${who}`, agentGrant: null as any })).secretKey;
  }
  return {
    accountId,
    projectId,
    users,
    jsonAs: async (who, path) => {
      const res = await app.request(`/v1/projects/${projectId}${path}`, { headers: { Authorization: `Bearer ${secrets[who]}` } });
      return { status: res.status, body: await res.json() };
    },
    remove: async () => {
      await db.execute(sql`delete from kortix.role_assignments where role_id = ${roleId}::uuid`);
      await db.execute(sql`delete from kortix.role_permissions where role_id = ${roleId}::uuid`);
      await db.execute(sql`delete from kortix.roles where role_id = ${roleId}::uuid`);
      await db.execute(sql`delete from kortix.account_tokens where account_id = ${accountId}`);
      await db.delete(projects).where(eq(projects.accountId, accountId));
      await db.delete(accounts).where(eq(accounts.accountId, accountId));
    },
  };
}
