import { describe, expect, test } from 'bun:test';
import { decideAppCaller, resolveAppCaller, type AppCallerApp } from './caller-identity';

const PERSON = 'person-1';
const LAUNCHER = 'launcher-1';
const SA = 'sa-outreach';
const APP: AppCallerApp = { appId: 'app-1', accountId: 'acct-1', projectId: 'proj-1', accessMode: 'project', createdBy: null };

describe('decideAppCaller: who a credential names to an App', () => {
  test("a person's own credential (browser or PAT): the person, no agent", () => {
    expect(decideAppCaller({ userId: PERSON })).toEqual({ subjectUserId: PERSON, personUserId: PERSON, agent: null });
  });

  test('an agent session a person prompted: the agent itself; the person only as on_behalf_of', () => {
    expect(decideAppCaller({ userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: PERSON }, 'outreach')).toEqual({
      subjectUserId: SA,
      personUserId: null,
      agent: { serviceAccountId: SA, name: 'outreach', sessionId: 's-1', onBehalfOfUserId: PERSON },
    });
  });

  test('an unattended agent session: the agent itself, never the launcher', () => {
    expect(decideAppCaller({ userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: null }, 'outreach')).toEqual({
      subjectUserId: SA,
      personUserId: null,
      agent: { serviceAccountId: SA, name: 'outreach', sessionId: 's-1', onBehalfOfUserId: null },
    });
  });

  test('an agent key (service account, no session): the agent itself', () => {
    expect(decideAppCaller({ userId: SA, serviceAccountId: SA, sessionId: null }, 'outreach').subjectUserId).toBe(SA);
  });

  test('My Kortix (no service account): its person, else its session, never the token user', () => {
    expect(decideAppCaller({ userId: LAUNCHER, sessionId: 's-9', onBehalfOfUserId: PERSON })).toEqual({
      subjectUserId: PERSON,
      personUserId: PERSON,
      agent: { serviceAccountId: null, name: null, sessionId: 's-9', onBehalfOfUserId: PERSON },
    });
    expect(decideAppCaller({ userId: LAUNCHER, sessionId: 's-9', onBehalfOfUserId: null }).subjectUserId).toBe('session:s-9');
  });

  test('a direct service-account bearer (a bot): that service account, marked as a machine, never a person', () => {
    expect(decideAppCaller({ userId: 'sa-bot', serviceAccount: true })).toEqual({
      subjectUserId: 'sa-bot',
      personUserId: null,
      agent: { serviceAccountId: 'sa-bot', name: null, sessionId: null, onBehalfOfUserId: null },
    });
  });
});

describe('resolveAppCaller', () => {
  test('a named agent is named whatever its person may open: its own access decides', async () => {
    let checked = 0;
    const caller = await resolveAppCaller(APP, { userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: PERSON }, {
      agentNameOf: async () => 'outreach',
      personMayOpenApp: async () => { checked += 1; return false; },
    });
    expect(caller.subjectUserId).toBe(SA);
    expect(caller.agent?.name).toBe('outreach');
    expect(checked).toBe(0);
  });

  test('Strix review 7: a session switched to another agent names the agent it runs, never the one its token was minted for', async () => {
    const accounts: Record<string, string> = { outreach: SA, researcher: 'sa-researcher' };
    const deps = {
      agentNameOf: async (_account: string, id: string) => Object.entries(accounts).find(([, sa]) => sa === id)?.[0] ?? null,
      agentAccountOf: async (_account: string, _project: string, name: string) => accounts[name] ?? null,
    };
    const minted = { userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: PERSON };
    const switched = await resolveAppCaller(APP, { ...minted, runningAgent: 'researcher' }, deps);
    expect(switched.subjectUserId).toBe('sa-researcher');
    expect(switched.agent?.name).toBe('researcher');
    // The running agent has no identity: the session is named, never the minted agent.
    const bare = await resolveAppCaller(APP, { ...minted, runningAgent: 'scratch' }, { ...deps, personMayOpenApp: async () => false });
    expect(bare.agent?.serviceAccountId).toBeNull();
    expect(bare.subjectUserId).toBe('session:s-1');
    // The agent it was minted for: unchanged.
    expect((await resolveAppCaller(APP, { ...minted, runningAgent: 'outreach' }, deps)).subjectUserId).toBe(SA);
  });

  test('My Kortix names its person only when that person may open the App', async () => {
    const credential = { userId: LAUNCHER, sessionId: 's-9', onBehalfOfUserId: PERSON };
    const own = { sessionReader: async (_app: unknown, userId: string) => ({ userId, guest: false }) };
    expect((await resolveAppCaller(APP, credential, { ...own, personMayOpenApp: async () => true })).subjectUserId).toBe(PERSON);
    expect((await resolveAppCaller(APP, credential, { ...own, personMayOpenApp: async () => false })).subjectUserId).toBe('session:s-9');
    expect((await resolveAppCaller(APP, credential, { ...own, personMayOpenApp: async () => { throw new Error('db down'); } })).personUserId).toBeNull();
  });

  test('My Kortix a guest reached names the guest while the guest may open the App, else its session; never its person (AD88)', async () => {
    const GUEST = '00000000-0000-4000-8000-0000000000aa';
    const credential = { userId: LAUNCHER, sessionId: 's-10', onBehalfOfUserId: PERSON };
    const reached = { sessionReader: async () => ({ userId: GUEST, guest: true }) };
    const opens = (who: string) => async (_app: unknown, userId: string) => userId === who;
    expect((await resolveAppCaller(APP, credential, { ...reached, personMayOpenApp: opens(GUEST) })).personUserId).toBe(GUEST);
    expect((await resolveAppCaller(APP, credential, { ...reached, personMayOpenApp: opens(PERSON) })).subjectUserId).toBe('session:s-10');
    // A failed read names the session.
    const failed = await resolveAppCaller(APP, credential, { sessionReader: async () => { throw new Error('db down'); }, personMayOpenApp: async () => true });
    expect(failed.subjectUserId).toBe('session:s-10');
  });
});
