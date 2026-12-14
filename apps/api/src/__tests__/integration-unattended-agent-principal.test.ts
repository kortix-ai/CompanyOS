/**
 * Integration test (real local DB): a session token that names its own agent
 * (nobody drives the session) authorizes as that agent, whatever its grant.
 *
 * An ungoverned agent (no `agents:` declared, null grant) and My Kortix act
 * as the person who drives them. When nobody does (a trigger, a shared inbox,
 * a channel sender who is no person), the token names the agent's service
 * account and the session must act as the agent under its ceiling: never as
 * the workspace owner who stood in to launch the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { accountMembers } from '@kortix/db';
import { db } from '../shared/db';
import { actingPrincipal, actorForToken } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const SA = crypto.randomUUID();
const MY_KORTIX_SA = crypto.randomUUID();

async function raw(text: string): Promise<void> {
  await db.execute(sql.raw(text));
}

async function seedToken(input: { userId: string; serviceAccountId: string; grant: object | null }): Promise<string> {
  const tokenId = crypto.randomUUID();
  const grant = input.grant ? `'${JSON.stringify(input.grant)}'::jsonb` : 'null';
  await raw(
    `insert into kortix.account_tokens
       (token_id, account_id, user_id, name, public_key, secret_key_hash, project_id, session_id, agent_grant, service_account_id)
     values ('${tokenId}','${ACCOUNT}','${input.userId}','s','pk-${tokenId}','sk-${tokenId}',
             '${PROJECT}','sess-${tokenId}',${grant},'${input.serviceAccountId}')`,
  );
  return tokenId;
}

beforeAll(async () => {
  await raw(`insert into auth.users (id, email) values ('${OWNER}', 'owner-${OWNER}@example.test')`);
  await raw(`insert into kortix.accounts (account_id, name) values ('${ACCOUNT}','unattended-agent')`);
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  await raw(
    `insert into kortix.projects (project_id, account_id, name, repo_url)
     values ('${PROJECT}','${ACCOUNT}','p','https://example.invalid/p.git')`,
  );
  await raw(
    `insert into kortix.service_accounts (service_account_id, account_id, name, secret_hash, public_prefix, project_id, agent_name)
     values ('${SA}','${ACCOUNT}','default','h-${SA}','kortix_sa_ua','${PROJECT}','default'),
            ('${MY_KORTIX_SA}','${ACCOUNT}','My Kortix','h-${MY_KORTIX_SA}','kortix_sa_mk','${PROJECT}','mykortix')`,
  );
});

afterAll(async () => {
  await raw(`delete from kortix.accounts where account_id = '${ACCOUNT}'`);
  await raw(`delete from auth.users where id = '${OWNER}'`);
});

describe('a session token that names its own agent', () => {
  test('an ungoverned agent nobody drives acts as its service account, under its ceiling', async () => {
    const tokenId = await seedToken({ userId: SA, serviceAccountId: SA, grant: null });
    const actor = await actorForToken(SA, ACCOUNT, tokenId);
    expect(actor.credential.kind).toBe('agent_session');
    expect(actingPrincipal(actor)).toEqual({ type: 'service_account', id: SA });
    // Inside the default ceiling: the agent does its job.
    expect((await authorize(actor, 'project.session.read', { type: 'project', id: PROJECT })).allowed).toBe(true);
    // A person-only action is never the agent's.
    const humanOnly = await authorize(actor, 'project.delete', { type: 'project', id: PROJECT });
    expect(humanOnly.allowed).toBe(false);
  });

  test('My Kortix nobody drives acts as its own service account, never its person or the owner', async () => {
    const tokenId = await seedToken({
      userId: MY_KORTIX_SA,
      serviceAccountId: MY_KORTIX_SA,
      grant: { agent: 'mykortix', permissions: 'all', connectors: 'all' },
    });
    const actor = await actorForToken(MY_KORTIX_SA, ACCOUNT, tokenId);
    expect(actingPrincipal(actor)).toEqual({ type: 'service_account', id: MY_KORTIX_SA });
    expect((await authorize(actor, 'project.session.read', { type: 'project', id: PROJECT })).allowed).toBe(true);
  });

  test('the same ungoverned agent while a person drives it acts as that person', async () => {
    const tokenId = await seedToken({ userId: OWNER, serviceAccountId: SA, grant: null });
    const actor = await actorForToken(OWNER, ACCOUNT, tokenId);
    expect(actingPrincipal(actor)).toEqual({ type: 'user', id: OWNER });
  });
});
