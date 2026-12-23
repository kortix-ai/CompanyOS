/**
 * The one session agent switch (KRTX-5912) against real Postgres: its
 * refusals, its order against prompt admission, and what a running box that
 * does not load the agent leaves behind. Only the box and the grants are
 * stubbed; the session row, its lock and the inbox are real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { accounts, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

const calls: string[] = [];
let turnInFlight: boolean | null = false;
let reachable = true;
/** What happens to the box while the switch waits for its health answer. */
let whileProbed: (() => Promise<unknown>) | null = null;
let declared = true;
let ownerMay = true;
let callerMay = true;
/** What each runtime reload of the switch answers, in order; the last one repeats. */
let reloads: Array<() => Promise<Record<string, unknown>>> = [];
const applied = async () => ({ applied: true, runtime_reload: null });
const keptOld = async () => ({ applied: false, runtime_reload: 'kept-old', reason: 'the new config did not pass its check' });

const realGrant = await import('../projects/lib/session-token-grant');
mock.module('../projects/lib/session-token-grant', () => ({ ...realGrant, agentLaunchableInProject: async () => declared }));
const realReload = await import('../projects/lib/session-reload');
mock.module('../projects/lib/session-reload', () => ({
  ...realReload,
  readSandboxConfigState: async () => {
    await whileProbed?.();
    return { reachable, turnInFlight };
  },
  reloadSessionConfig: async () => {
    calls.push(`reload as ${await savedAgent()}`);
    return (reloads.length > 1 ? reloads.shift()! : reloads[0]!)();
  },
  reloadDetail: () => 'Reloaded.',
}));
const realRepoint = await import('../config-releases/repoint');
mock.module('../config-releases/repoint', () => ({
  ...realRepoint,
  ownerMayUseAgent: async () => ownerMay,
  noteAgentSwitched: async (_subject: unknown, from: string, to: string) => {
    calls.push(`${from} -> ${to}`);
  },
}));
const realView = await import('../config-releases/view');
mock.module('../config-releases/view', () => ({ ...realView, viewAgentSwitchRefusal: async () => null }));

const { switchSessionAgentInPlace } = await import('../projects/lib/session-agent-switch');
const { keepAgentSwitch, SessionAgentMoved } = await import('../projects/lib/session-agent-lock');
const { enqueueContinueSessionCommand } = await import('../projects/session-lifecycle/store');
const { drainSessionLifecycleQueue } = await import('../projects/session-lifecycle/drain');
const { retryInboxPrompt } = await import('../projects/session-lifecycle/inbox-rows');
const { RUNTIME_WAKE_LEASE_MS } = await import('../projects/session-lifecycle/runtime-wake-fence');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
let SESSION = '';

const row = async () => (await db.select().from(projectSessions).where(eq(projectSessions.sessionId, SESSION)))[0]!;
const savedAgent = async () => (await row()).agentName;
const accepted = () => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, SESSION));
/** The session's box row, as the control plane keeps it. */
const boxIs = (status: typeof sessionSandboxes.$inferInsert.status, metadata: Record<string, unknown> = {}) =>
  db.insert(sessionSandboxes).values({ sandboxId: SESSION, sessionId: SESSION, accountId: ACCOUNT, projectId: PROJECT, status, metadata })
    .onConflictDoUpdate({ target: sessionSandboxes.sessionId, set: { status, metadata } });
/** What a wake writes on the row it leaves `stopped` (`resumeStoppedSandbox`), claimed `agoMs` ago. */
const wake = (agoMs = 0) => ({
  runtimeWakeId: crypto.randomUUID(),
  runtimeWakeStartedAt: new Date(Date.now() - agoMs).toISOString(),
  runtimeWakeLeaseExpiresAt: new Date(Date.now() - agoMs + RUNTIME_WAKE_LEASE_MS).toISOString(),
});
const refusedAsBusy = async () => {
  expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
  expect(calls).toEqual([]);
  expect(await row()).toMatchObject({ agentName: 'kortix', metadata: { model: 'kept' } });
  expect((await row()).metadata).not.toHaveProperty('agent_switch');
  // The refused agent is not the one the next message is accepted under.
  await expect(send('reviewer')).rejects.toBeInstanceOf(SessionAgentMoved);
  expect((await send('kortix')).deduped).toBe(false);
};
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

async function switchTo(to: string, options: { promptKey?: string; canManageLifecycle?: boolean } = {}) {
  return switchSessionAgentInPlace({
    loaded: {
      row: { projectId: PROJECT, accountId: ACCOUNT, repoUrl: 'https://example.test/repo.git', defaultBranch: 'main', manifestPath: 'kortix.yaml', metadata: {} },
      userId: PERSON,
    },
    visible: { row: await row(), canManageLifecycle: options.canManageLifecycle ?? true },
    projectId: PROJECT,
    sessionId: SESSION,
    to,
    promptKey: options.promptKey,
    assertCallerMayRun: async (agent) => {
      if (!callerMay) throw new Error(`403 ${agent}`);
    },
  });
}

/** A prompt as `POST …/prompts` queues it: accepted only while the session runs `runsAgent`. */
function send(runsAgent: string, key: string = crypto.randomUUID()) {
  return enqueueContinueSessionCommand({
    source: 'ui', projectId: PROJECT, accountId: ACCOUNT, sessionId: SESSION, actorUserId: PERSON,
    text: 'say hi', idempotencyKey: key, clientMessageId: key, parts: [{ type: 'text', text: 'say hi' }], runsAgent,
  });
}
/** A message no composer sent (a Slack follow-up, a trigger): it names no agent and no client id. */
function automation(key: string) {
  return enqueueContinueSessionCommand({
    source: 'trigger:cron', projectId: PROJECT, accountId: ACCOUNT, sessionId: SESSION, actorUserId: PERSON, text: 'the report is due', idempotencyKey: key,
  });
}
const delivered = () => db.update(sessionLifecycleCommands).set({ status: 'succeeded' }).where(eq(sessionLifecycleCommands.sessionId, SESSION));

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'agent-switch-test' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'agent-switch-test', repoUrl: 'https://example.test/repo.git' });
});
beforeEach(async () => {
  SESSION = crypto.randomUUID();
  await db.insert(projectSessions).values({
    sessionId: SESSION, accountId: ACCOUNT, projectId: PROJECT, branchName: SESSION, baseRef: 'main',
    agentName: 'kortix', status: 'stopped', createdBy: PERSON, visibility: 'project', metadata: { model: 'kept' },
  });
  calls.length = 0;
  turnInFlight = false;
  reachable = declared = ownerMay = callerMay = true;
  whileProbed = null;
  reloads = [applied];
});
afterAll(async () => {
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.projectId, PROJECT));
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, PROJECT));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('the switch', () => {
  test('a running, idle box: the row moves, then the box loads the agent; the lease ends', async () => {
    expect(await switchTo('reviewer')).toEqual({ ok: true, agent_name: 'reviewer', previous_agent: 'kortix', applied_live: true, detail: 'Reloaded.' });
    expect(calls).toEqual(['kortix -> reviewer', 'reload as reviewer']);
    expect(await row()).toMatchObject({ agentName: 'reviewer', metadata: { model: 'kept' } });
    expect((await row()).metadata).not.toHaveProperty('agent_switch');
  });

  for (const status of ['stopped', 'error', 'archived'] as const) {
    test(`a box that is ${status}: the row moves and the next start runs the agent; no reload`, async () => {
      reachable = false;
      await boxIs(status);
      expect(await switchTo('reviewer')).toMatchObject({ ok: true, agent_name: 'reviewer', applied_live: false });
      expect(calls).toEqual(['kortix -> reviewer']);
      expect(await savedAgent()).toBe('reviewer');
    });
  }

  for (const status of ['active', 'provisioning'] as const) {
    test(`a box that is ${status} and does not answer may work on the old agent → 409 SESSION_BUSY, nothing moves`, async () => {
      reachable = false;
      turnInFlight = null;
      await boxIs(status);
      await refusedAsBusy();
    });
  }

  test('a stopped box that is waking starts on the old agent → 409 SESSION_BUSY, nothing moves', async () => {
    reachable = false;
    await boxIs('stopped', wake());
    await refusedAsBusy();
  });

  test('a session that starts its first box, or a new one, has no box row yet → 409 SESSION_BUSY, nothing moves', async () => {
    reachable = false;
    await db.update(projectSessions).set({ status: 'provisioning' }).where(eq(projectSessions.sessionId, SESSION));
    await refusedAsBusy();
  });

  test('a new box takes the agent saved when its start began, not the one an open read before the switch', async () => {
    reachable = false;
    const read = await row();
    expect(await switchTo('reviewer')).toMatchObject({ ok: true, applied_live: false });
    // No repository behind the project: the roster cannot be read, so nothing is re-pointed.
    const project = { projectId: PROJECT, accountId: ACCOUNT, repoUrl: '/nonexistent/repo.git', defaultBranch: 'main', manifestPath: null };
    expect(await realRepoint.agentForNewBox(project, read)).toBe('reviewer');
  });

  test('a wake whose lease ended without a box holds no switch', async () => {
    reachable = false;
    await boxIs('stopped', wake(RUNTIME_WAKE_LEASE_MS + 1_000));
    expect(await switchTo('reviewer')).toMatchObject({ ok: true, agent_name: 'reviewer', applied_live: false });
  });

  test('the box row is read when the agent moves, not before the probe: one that woke refuses, one that parked is switched', async () => {
    reachable = false;
    await boxIs('stopped');
    for (const woke of [() => boxIs('active'), () => boxIs('stopped', wake())]) {
      whileProbed = woke;
      expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
      expect(await savedAgent()).toBe('kortix');
    }
    whileProbed = () => boxIs('stopped');
    expect(await switchTo('reviewer')).toMatchObject({ ok: true, applied_live: false });
    expect(await savedAgent()).toBe('reviewer');
  });

  test('refusals change nothing: a running turn, an undeclared agent, a caller, owner or role that may not', async () => {
    turnInFlight = true;
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    turnInFlight = false;
    declared = false;
    expect(await switchTo('ghost')).toMatchObject({ ok: false, status: 400, body: { code: 'AGENT_NOT_DECLARED' } });
    declared = true;
    callerMay = false;
    await expect(switchTo('reviewer')).rejects.toThrow('403');
    callerMay = true;
    ownerMay = false;
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 403, body: { code: 'AGENT_NOT_AUTHORIZED' } });
    ownerMay = true;
    expect(await switchTo('reviewer', { canManageLifecycle: false })).toMatchObject({ ok: false, status: 403 });
    expect(calls).toEqual([]);
    expect(await savedAgent()).toBe('kortix');
  });

  test('the same agent again → ok, nothing moves', async () => {
    expect(await switchTo('kortix')).toMatchObject({ ok: true, agent_name: 'kortix', previous_agent: 'kortix', applied_live: false });
    expect(calls).toEqual([]);
  });
});

describe('a switch and a prompt keep one order', () => {
  test('a waiting prompt, or one a Stop holds, refuses the switch', async () => {
    const { row: prompt } = await send('kortix');
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    await db.update(sessionLifecycleCommands).set({ status: 'succeeded', result: { stop_paused: true } }).where(eq(sessionLifecycleCommands.commandId, prompt.commandId));
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    expect(await savedAgent()).toBe('kortix');
  });

  test('a message no composer sent refuses the switch too, queued or on its way', async () => {
    await automation(crypto.randomUUID());
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    await db.update(sessionLifecycleCommands).set({ status: 'running' }).where(eq(sessionLifecycleCommands.sessionId, SESSION));
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    await delivered();
    expect(await switchTo('reviewer')).toMatchObject({ ok: true });
  });

  test('one that arrives while the box loads the agent is not delivered until the switch settled', async () => {
    const box = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    reloads = [async () => { loading.resolve(); await box.promise; return keptOld(); }, applied];
    const switched = switchTo('reviewer');
    await loading.promise;
    const key = crypto.randomUUID();
    await automation(key);
    await drainSessionLifecycleQueue({ idempotencyKey: key, coalesce: false });
    expect((await accepted())[0]).toMatchObject({ status: 'queued', attempts: 0, result: { admission_reason: 'turn_active' } });
    box.resolve();
    expect((await switched).ok).toBe(false);
    expect(await savedAgent()).toBe('kortix');
  });

  test('a prompt that is being written when the switch asks: the switch waits for it, then refuses', async () => {
    let commit = () => {};
    const inserted = Promise.withResolvers<void>();
    const writer = db.transaction(async (tx) => {
      // Any producer: the lock is the insert's own foreign key, not something it opts into.
      await tx.insert(sessionLifecycleCommands).values({
        commandType: 'continue_session', source: 'ui', status: 'queued', projectId: PROJECT, accountId: ACCOUNT,
        actorUserId: PERSON, sessionId: SESSION, payload: { text: 'say hi' },
      });
      inserted.resolve();
      await new Promise<void>((resolve) => { commit = resolve; });
    });
    await inserted.promise;
    let answered = false;
    const switched = switchTo('reviewer').finally(() => { answered = true; });
    await settle();
    expect(answered).toBe(false);
    commit();
    await writer;
    expect(await switched).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    expect(await savedAgent()).toBe('kortix');
  });

  test('a switch and a send at the same instant: exactly one of them is accepted, every time', async () => {
    reachable = false;
    for (let round = 0; round < 25; round += 1) {
      const from = await savedAgent();
      const to = from === 'kortix' ? 'reviewer' : 'kortix';
      const [switched, sent] = await Promise.all([
        switchTo(to),
        send(from).then(() => true, (error: unknown) => {
          if (error instanceof SessionAgentMoved) return false;
          throw error;
        }),
      ]);
      expect(switched.ok).toBe(!sent);
      expect(await savedAgent()).toBe(switched.ok ? to : from);
      await delivered();
    }
  });

  test('a prompt sent while the box loads the agent waits, and is accepted under the agent that settled', async () => {
    for (const [answer, settled] of [[applied, 'reviewer'], [keptOld, 'kortix']] as const) {
      await db.update(projectSessions).set({ agentName: 'kortix' }).where(eq(projectSessions.sessionId, SESSION));
      await delivered();
      const box = Promise.withResolvers<void>();
      const loading = Promise.withResolvers<void>();
      reloads = [async () => { loading.resolve(); await box.promise; return answer(); }, applied];
      const switched = switchTo('reviewer');
      await loading.promise;
      let answered = false;
      const sent = send(settled).finally(() => { answered = true; });
      await settle();
      expect(answered).toBe(false);
      box.resolve();
      expect((await switched).ok).toBe(settled === 'reviewer');
      expect((await sent).deduped).toBe(false);
      expect(await savedAgent()).toBe(settled);
    }
  });

  test('a prompt checked for an agent the session no longer runs is not queued', async () => {
    reachable = false;
    await switchTo('reviewer');
    await expect(send('kortix')).rejects.toBeInstanceOf(SessionAgentMoved);
    expect(await accepted()).toHaveLength(0);
  });

  test('"send now" on a failed prompt waits for the running switch too', async () => {
    const { row: prompt } = await send('kortix');
    await db.update(sessionLifecycleCommands).set({ status: 'failed' }).where(eq(sessionLifecycleCommands.commandId, prompt.commandId));
    const box = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    reloads = [async () => { loading.resolve(); await box.promise; return applied(); }];
    const switched = switchTo('reviewer');
    await loading.promise;
    const retried = retryInboxPrompt(SESSION, prompt.commandId, { userId: PERSON });
    await settle();
    expect((await accepted())[0]?.status).toBe('failed');
    box.resolve();
    expect((await switched).ok).toBe(true);
    expect(await retried).toMatchObject({ status: 'queued' });
  });

  test('a switch whose API process died stops holding prompts when its lease ends', async () => {
    await db.update(projectSessions).set({ metadata: { agent_switch: { id: 'dead', until: Date.now() - 1 } } }).where(eq(projectSessions.sessionId, SESSION));
    expect((await send('kortix')).deduped).toBe(false);
  });

  test('a running switch renews its lease, and only its own', async () => {
    const until = async () => (await row()).metadata?.agent_switch as { id: string; until: number };
    const mark = { id: 'mine', until: Date.now() + 500 };
    await db.update(projectSessions).set({ metadata: { agent_switch: mark } }).where(eq(projectSessions.sessionId, SESSION));
    const stopOther = keepAgentSwitch(SESSION, 'another', 20);
    await settle(80);
    stopOther();
    expect(await until()).toEqual(mark);
    const stop = keepAgentSwitch(SESSION, 'mine', 20);
    // Waits for the write, however slow the machine: a renewal that never comes fails on the test's own timeout.
    while ((await until()).until <= mark.until) await settle(20);
    stop();
  });
});

describe('a retried prompt', () => {
  test('one already accepted moves nothing, whatever the session runs now', async () => {
    reachable = false;
    const key = crypto.randomUUID();
    expect(await switchTo('reviewer', { promptKey: key })).toMatchObject({ ok: true });
    const first = await send('reviewer', key);
    await delivered();
    expect(await switchTo('kortix')).toMatchObject({ ok: true });
    calls.length = 0;

    expect(await switchTo('reviewer', { promptKey: key })).toMatchObject({ ok: true });
    expect(calls).toEqual([]);
    expect(await savedAgent()).toBe('kortix');
    expect(await send('reviewer', key)).toMatchObject({ deduped: true, row: { commandId: first.row.commandId } });
    expect(await accepted()).toHaveLength(1);
  });
});

describe('a box that does not load the agent', () => {
  const outcomes: Array<[string, () => Promise<Record<string, unknown>>]> = [
    ['keeps its old config', keptOld],
    ['already refused this config', async () => ({ applied: false, runtime_reload: null, reason: 'the release already failed on this sandbox' })],
    ['does not answer', async () => ({ applied: false, runtime_reload: null, reason: 'the sandbox did not answer the config convergence' })],
    ['pushed a config its runtime refused', async () => ({ applied: true, runtime_reload: 'kept-old' })],
  ];
  for (const [name, answer] of outcomes) {
    test(`${name} → 409 AGENT_NOT_LOADED; the session and the box keep the old agent`, async () => {
      reloads = [answer, applied];
      expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'AGENT_NOT_LOADED' } });
      // The box is asked again under the old agent: it may have moved before it failed.
      expect(calls).toEqual(['kortix -> reviewer', 'reload as reviewer', 'reviewer -> kortix', 'reload as kortix']);
      expect(await row()).toMatchObject({ agentName: 'kortix', metadata: { model: 'kept' } });
      expect((await row()).metadata).not.toHaveProperty('agent_switch');
    });
  }

  test('a reload that throws puts the agent back too', async () => {
    reloads = [async () => { throw new Error('compile failed'); }, applied];
    await expect(switchTo('reviewer')).rejects.toThrow('compile failed');
    expect(await savedAgent()).toBe('kortix');
    expect((await row()).metadata).not.toHaveProperty('agent_switch');
  });

  test('a turn that started meanwhile → 409 SESSION_BUSY; the agent goes back and the turn is not touched again', async () => {
    reloads = [async () => ({ applied: false, runtime_reload: null, reason: 'session is mid-turn' })];
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    expect(calls).toEqual(['kortix -> reviewer', 'reload as reviewer', 'reviewer -> kortix']);
    expect(await savedAgent()).toBe('kortix');
  });

  test('a box that already runs the config is switched', async () => {
    reloads = [async () => ({ applied: false, runtime_reload: null, reason: 'already current' })];
    expect(await switchTo('reviewer')).toMatchObject({ ok: true, agent_name: 'reviewer', applied_live: true });
    expect(await savedAgent()).toBe('reviewer');
  });
});
