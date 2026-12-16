import { describe, expect, test } from 'bun:test';
import { agentShareWarns, personWorkspaceRole } from './agent-share-warning';

describe('the agent share warning in the share dialog (Drive-style Access Plan AD87)', () => {
  test('a person reads at their rung: owner and admin from the account, guest below member', () => {
    expect(personWorkspaceRole({ account_role: 'owner', effective_project_role: null })).toBe('owner');
    expect(personWorkspaceRole({ account_role: 'member', effective_project_role: 'manager' })).toBe('manager');
    expect(personWorkspaceRole({ account_role: 'member', effective_project_role: null })).toBe('member');
    expect(personWorkspaceRole({ account_role: 'guest', effective_project_role: null })).toBe('guest');
    expect(personWorkspaceRole(undefined)).toBeNull();
  });

  test('an agent with no role warns for everyone below an owner', () => {
    expect(agentShareWarns(null, ['owner'])).toBe(false);
    expect(agentShareWarns(null, ['admin'])).toBe(true);
    expect(agentShareWarns(null, ['owner', 'guest'])).toBe(true);
  });

  test('an agent at member warns only for a guest or a person with no role', () => {
    expect(agentShareWarns('member', ['member', 'manager'])).toBe(false);
    expect(agentShareWarns('member', ['guest'])).toBe(true);
    expect(agentShareWarns('member', [null])).toBe(true);
    expect(agentShareWarns('member', [])).toBe(false);
  });
});
