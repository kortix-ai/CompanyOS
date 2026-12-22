import { beforeEach, describe, expect, mock, test } from 'bun:test';

// The one session agent switch (KRTX-5912): its refusals, its order (refuse,
// then move the column, then swap the box) and its rollback. The collaborators
// are stubbed; the column's compare-and-set is the DB flow SESS-68/SESS-71.

const calls: string[] = [];
let turnInFlight: boolean | null = false;
let reachable = true;
let pending = false;
let declared = true;
let ownerMay = true;
let callerMay = true;
let midTurn = false;
let columnMoves = true;

const realInbox = await import('../session-lifecycle/inbox-rows');
mock.module('../session-lifecycle/inbox-rows', () => ({
  ...realInbox,
  inboxSendState: async () => ({ held: false, pending }),
}));
const realGrant = await import('./session-token-grant');
mock.module('./session-token-grant', () => ({ ...realGrant, agentLaunchableInProject: async () => declared }));
const realReload = await import('./session-reload');
mock.module('./session-reload', () => ({
  ...realReload,
  readSandboxConfigState: async () => ({ reachable, turnInFlight }),
  reloadSessionConfig: async () => {
    calls.push('reload');
    return midTurn ? { reason: 'session is mid-turn' } : { reloaded: true };
  },
  reloadDetail: () => 'Reloaded.',
}));
const realRepoint = await import('../../config-releases/repoint');
mock.module('../../config-releases/repoint', () => ({
  ...realRepoint,
  ownerMayUseAgent: async () => ownerMay,
  switchSessionAgent: async (_subject: unknown, from: string | null, to: string | null) => {
    calls.push(`column ${from} -> ${to}`);
    return columnMoves;
  },
}));
const realView = await import('../../config-releases/view');
mock.module('../../config-releases/view', () => ({ ...realView, viewAgentSwitchRefusal: async () => null }));

const { switchSessionAgentInPlace } = await import('./session-agent-switch');

const loaded = {
  row: { projectId: 'project', accountId: 'acct', repoUrl: 'https://example.test/repo.git', defaultBranch: 'main', manifestPath: 'kortix.yaml', metadata: {} },
  userId: 'person',
};
const visibleOn = (agentName: string, canManageLifecycle = true) => ({
  row: { agentName, createdBy: 'person', baseRef: 'main', spaceId: null },
  canManageLifecycle,
});
const switchTo = (to: string, from = 'kortix', canManageLifecycle = true) =>
  switchSessionAgentInPlace({
    loaded,
    visible: visibleOn(from, canManageLifecycle),
    projectId: 'project',
    sessionId: 'session',
    to,
    assertCallerMayRun: async (agent) => {
      calls.push(`caller may run ${agent}`);
      if (!callerMay) throw new Error('403 agent_not_accessible');
    },
  });

beforeEach(() => {
  calls.length = 0;
  turnInFlight = false;
  reachable = true;
  pending = false;
  declared = true;
  ownerMay = true;
  callerMay = true;
  midTurn = false;
  columnMoves = true;
});

describe('switchSessionAgentInPlace', () => {
  test('an idle box: the column moves first, then the box swaps; the switch is live', async () => {
    expect(await switchTo('reviewer')).toEqual({ ok: true, agent_name: 'reviewer', previous_agent: 'kortix', applied_live: true, detail: 'Reloaded.' });
    expect(calls).toEqual(['caller may run reviewer', 'column kortix -> reviewer', 'reload']);
  });

  test('a stopped box: the column moves and the next start runs the agent; no swap', async () => {
    reachable = false;
    expect(await switchTo('reviewer')).toMatchObject({ ok: true, agent_name: 'reviewer', applied_live: false });
    expect(calls).toEqual(['caller may run reviewer', 'column kortix -> reviewer']);
  });

  test('a running turn → 409 SESSION_BUSY; the column never moves', async () => {
    turnInFlight = true;
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    expect(calls).toEqual(['caller may run reviewer']);
  });

  test('a prompt waiting in the queue → 409 SESSION_BUSY: an accepted prompt runs the agent it was accepted under', async () => {
    pending = true;
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    expect(calls).toEqual(['caller may run reviewer']);
  });

  test('a turn that starts during the swap puts the agent back → 409, also a session on the workspace default', async () => {
    midTurn = true;
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'SESSION_BUSY' } });
    expect(calls).toEqual(['caller may run reviewer', 'column kortix -> reviewer', 'reload', 'column reviewer -> kortix']);
    calls.length = 0;
    expect(await switchTo('reviewer', 'default')).toMatchObject({ ok: false, status: 409 });
    expect(calls).toEqual(['caller may run reviewer', 'column default -> reviewer', 'reload', 'column reviewer -> default']);
  });

  test('a concurrent switch won → 409 AGENT_CHANGED; no swap', async () => {
    columnMoves = false;
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 409, body: { code: 'AGENT_CHANGED' } });
    expect(calls).not.toContain('reload');
  });

  test('refusals change nothing: undeclared → 400, caller may not run → throws, owner may not run → 403, no lifecycle right → 403', async () => {
    declared = false;
    expect(await switchTo('ghost')).toMatchObject({ ok: false, status: 400, body: { code: 'AGENT_NOT_DECLARED' } });
    declared = true;
    callerMay = false;
    await expect(switchTo('reviewer')).rejects.toThrow('403');
    callerMay = true;
    ownerMay = false;
    expect(await switchTo('reviewer')).toMatchObject({ ok: false, status: 403, body: { code: 'AGENT_NOT_AUTHORIZED' } });
    ownerMay = true;
    expect(await switchTo('reviewer', 'kortix', false)).toMatchObject({ ok: false, status: 403 });
    expect(calls.filter((call) => call.startsWith('column') || call === 'reload')).toEqual([]);
  });

  test('the same agent again → 200, nothing moves', async () => {
    expect(await switchTo('kortix')).toMatchObject({ ok: true, agent_name: 'kortix', previous_agent: 'kortix', applied_live: false });
    expect(calls).toEqual([]);
  });
});
