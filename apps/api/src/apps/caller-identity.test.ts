import { describe, expect, test } from 'bun:test';
import { decideAppCaller, resolveAppCaller, type AppCallerApp } from './caller-identity';

const PERSON = 'person-1';
const LAUNCHER = 'launcher-1';
const SA = 'sa-outreach';
const APP: AppCallerApp = { appId: 'app-1', accountId: 'acct-1', projectId: 'proj-1', accessMode: 'project', createdBy: null };
const deps = (personMayOpen: boolean) => ({
  agentNameOf: async () => 'outreach',
  personMayOpenApp: async () => personMayOpen,
});

describe('decideAppCaller: who a credential names to an App', () => {
  test("a person's own credential (browser or PAT): the person, no agent", () => {
    expect(decideAppCaller({ userId: PERSON })).toEqual({ subjectUserId: PERSON, personUserId: PERSON, agent: null });
  });

  test('an agent session acting for a person: the person, with the agent beside them', () => {
    expect(decideAppCaller({ userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: PERSON }, 'outreach')).toEqual({
      subjectUserId: PERSON,
      personUserId: PERSON,
      agent: { serviceAccountId: SA, name: 'outreach', sessionId: 's-1' },
    });
  });

  test('an unattended agent session: the agent alone, never the launcher', () => {
    expect(decideAppCaller({ userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: null }, 'outreach')).toEqual({
      subjectUserId: SA,
      personUserId: null,
      agent: { serviceAccountId: SA, name: 'outreach', sessionId: 's-1' },
    });
  });

  test('an agent key (service account, no session): the agent alone', () => {
    expect(decideAppCaller({ userId: SA, serviceAccountId: SA, sessionId: null }, 'outreach')).toEqual({
      subjectUserId: SA,
      personUserId: null,
      agent: { serviceAccountId: SA, name: 'outreach', sessionId: null },
    });
  });

  test('a session agent with no service account (My Kortix): the person it acts for, else its session', () => {
    expect(decideAppCaller({ userId: LAUNCHER, sessionId: 's-9', onBehalfOfUserId: PERSON }).subjectUserId).toBe(PERSON);
    expect(decideAppCaller({ userId: LAUNCHER, sessionId: 's-9', onBehalfOfUserId: null })).toEqual({
      subjectUserId: 'session:s-9',
      personUserId: null,
      agent: { serviceAccountId: null, name: null, sessionId: 's-9' },
    });
  });

  test('a direct service-account bearer: that service account, no agent marker', () => {
    expect(decideAppCaller({ userId: 'sa-bot', serviceAccount: true })).toEqual({ subjectUserId: 'sa-bot', personUserId: null, agent: null });
  });
});

describe('resolveAppCaller: the person must be able to open the App', () => {
  const credential = { userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: PERSON };

  test('a person who may open the App is named, with the agent', async () => {
    const caller = await resolveAppCaller(APP, credential, deps(true));
    expect(caller.subjectUserId).toBe(PERSON);
    expect(caller.agent?.name).toBe('outreach');
  });

  test('a person who may not open the App is dropped: the agent alone', async () => {
    const caller = await resolveAppCaller(APP, credential, deps(false));
    expect(caller).toEqual({ subjectUserId: SA, personUserId: null, agent: { serviceAccountId: SA, name: 'outreach', sessionId: 's-1' } });
  });

  test('a failed access check drops the person rather than naming them', async () => {
    const caller = await resolveAppCaller(APP, credential, {
      agentNameOf: async () => 'outreach',
      personMayOpenApp: async () => { throw new Error('db down'); },
    });
    expect(caller.personUserId).toBeNull();
  });

  test("a person's own credential is not re-checked here (the gate already judged it)", async () => {
    let checked = 0;
    const caller = await resolveAppCaller(APP, { userId: PERSON }, {
      agentNameOf: async () => null,
      personMayOpenApp: async () => { checked += 1; return false; },
    });
    expect(caller.personUserId).toBe(PERSON);
    expect(checked).toBe(0);
  });
});
