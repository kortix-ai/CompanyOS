/**
 * The agent a session runs, for an App's agent allow-list (Drive-style Access
 * Plan AD90; Strix review 7 of PR #14665). A session token's service account
 * is fixed when it is minted, and an agent switch rewrites only the token's
 * grant: the token's identity counts only while it is the running agent's.
 *
 * The service-account repository is mocked: the identity of each agent name.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';

const SCOUT = '11111111-1111-4111-8111-111111111111';
const WORKER = '22222222-2222-4222-8222-222222222222';
const IDENTITY: Record<string, string> = { scout: SCOUT, worker: WORKER };

const realRepo = await import('../repositories/service-accounts');
mock.module('../repositories/service-accounts', () => ({
  ...realRepo,
  activeAgentServiceAccountId: async ({ agentName }: { agentName: string }) => IDENTITY[agentName] ?? null,
}));

const { sessionAgentServiceAccount } = await import('./access');

afterAll(() => mock.restore());

const app = { accountId: '33333333-3333-4333-8333-333333333333', projectId: '44444444-4444-4444-8444-444444444444' };

describe('sessionAgentServiceAccount', () => {
  test("a session that acts as its agent: the token's service account while it runs that agent", async () => {
    expect(await sessionAgentServiceAccount(app, 'scout', { type: 'service_account', id: SCOUT })).toBe(SCOUT);
  });

  test('a session minted for scout and switched to worker: no identity, so no allow-list row names it', async () => {
    expect(await sessionAgentServiceAccount(app, 'worker', { type: 'service_account', id: SCOUT })).toBeNull();
  });

  test("a session that acts as its person: the running agent's identity; an agent with none: null", async () => {
    expect(await sessionAgentServiceAccount(app, 'worker', { type: 'user', id: 'person' })).toBe(WORKER);
    expect(await sessionAgentServiceAccount(app, 'kortix', { type: 'user', id: 'person' })).toBeNull();
  });
});
