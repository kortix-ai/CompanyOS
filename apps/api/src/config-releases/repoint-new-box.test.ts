import { describe, expect, mock, test } from 'bun:test';

import { agentForNewBox } from './repoint';
import type { DeclaredAgentRoster } from './session-agent';

// A merged change request removed the agent a session was created with. Every
// reopen then built a new box for the removed agent, the env build threw
// "Agent … is not declared", and the session could never open again.
const project = { projectId: 'p1', accountId: 'a1', repoUrl: 'https://git.example.test/r.git', defaultBranch: 'main', manifestPath: null };
const session = { sessionId: 's1', agentName: 'worker', baseRef: 'main', createdBy: 'u1' };
const roster = (enabled: string[], defaultAgent: string | null): DeclaredAgentRoster => ({ enabled, defaultAgent, readable: true, governed: true, onlyDeclared: true });

function deps(r: DeclaredAgentRoster, ownerMay = true) {
  return {
    commitAt: async () => 'c'.repeat(40),
    loadRoster: async () => r,
    ownerMayUseAgent: mock(async () => ownerMay),
    repoint: mock(async () => true),
  };
}

describe('agentForNewBox', () => {
  test('re-points a dropped agent to the declared default before the box is built', async () => {
    const d = deps(roster(['analyst'], 'analyst'));
    expect(await agentForNewBox(project, session, d)).toBe('analyst');
    expect(d.repoint).toHaveBeenCalledWith({ projectId: 'p1', accountId: 'a1', sessionId: 's1', ownerUserId: 'u1' }, 'worker', 'analyst');
  });

  test('keeps a still-declared agent and writes nothing', async () => {
    const d = deps(roster(['worker', 'analyst'], 'analyst'));
    expect(await agentForNewBox(project, session, d)).toBe('worker');
    expect(d.repoint).not.toHaveBeenCalled();
  });

  test('keeps the dropped agent when the owner may not run the default', async () => {
    const d = deps(roster(['analyst'], 'analyst'), false);
    expect(await agentForNewBox(project, session, d)).toBe('worker');
    expect(d.repoint).not.toHaveBeenCalled();
  });

  test('keeps the stored agent when the manifest read fails', async () => {
    const d = { ...deps(roster([], null)), loadRoster: async () => { throw new Error('mirror unavailable'); } };
    expect(await agentForNewBox(project, session, d)).toBe('worker');
    expect(d.repoint).not.toHaveBeenCalled();
  });
});
