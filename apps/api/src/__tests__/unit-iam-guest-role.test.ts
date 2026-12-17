/**
 * Drive-style Access Plan AD88 (the guest role) and AD87 (the agent share
 * warning): the pure rules. What a guest's role row may do is in the seed
 * migration and the catalog parity suite; what a guest reaches through the
 * API is in the IAM-60..IAM-66 flows.
 */
import { describe, expect, test } from 'bun:test';
import {
  accountRoleForWorkspaceRole,
  inviteAcceptRole,
  parseWorkspaceRole,
  workspaceRoleFromRows,
  workspaceRoleRank,
} from '../iam/roles';
import { guestTier, objectGrantReaches } from '../iam/authorize';
import { agentShareWarningFor } from '../iam/agent-share-warning';

const PERSON = '00000000-0000-4000-a000-0000000000a1';
const GROUP = '00000000-0000-4000-a000-0000000000a2';

describe('the guest rung of the workspace ladder (AD88)', () => {
  test('guest sits below member', () => {
    expect(workspaceRoleRank('guest')).toBeLessThan(workspaceRoleRank('member'));
    expect(workspaceRoleRank('member')).toBeLessThan(workspaceRoleRank('manager'));
    expect(workspaceRoleRank('admin')).toBeLessThan(workspaceRoleRank('owner'));
  });

  test('a guest is stored as the account role guest, and reads back as guest', () => {
    expect(parseWorkspaceRole('guest')).toBe('guest');
    expect(accountRoleForWorkspaceRole('guest')).toBe('guest');
    expect(workspaceRoleFromRows('guest', null)).toBe('guest');
    // A project role a guest also holds wins: the stronger rung.
    expect(workspaceRoleFromRows('guest', 'manager')).toBe('manager');
    expect(workspaceRoleFromRows('guest', 'member')).toBe('member');
  });

  test('an invitation made for a guest accepts as a guest; an unknown role as a member', () => {
    expect(inviteAcceptRole('guest')).toBe('guest');
    expect(inviteAcceptRole('admin')).toBe('admin');
    expect(inviteAcceptRole('manager')).toBe('member');
    expect(inviteAcceptRole('member')).toBe('member');
  });

  test('a grant to everyone in the workspace does not reach a guest; a grant that names them does', () => {
    const everyone = { principalType: 'project', principalId: 'any' };
    expect(objectGrantReaches(everyone, PERSON, new Set())).toBe(true);
    expect(objectGrantReaches(everyone, PERSON, new Set(), true)).toBe(false);
    expect(objectGrantReaches({ principalType: 'user', principalId: PERSON }, PERSON, new Set(), true)).toBe(true);
    expect(objectGrantReaches({ principalType: 'group', principalId: GROUP }, PERSON, new Set([GROUP]), true)).toBe(true);
  });

  test('the guest tier is the system role key guest, or an account guest with no stronger system role', () => {
    expect(guestTier({ key: 'guest' }, 'guest')).toBe(true);
    expect(guestTier({ key: 'guest' }, 'member')).toBe(true);
    expect(guestTier({ key: 'member' }, 'member')).toBe(false);
    expect(guestTier(null, 'member')).toBe(false);
    expect(guestTier(null, null)).toBe(false);
    // Strix finding 5: on a split_pending workspace an account guest holds no
    // implicit tier. A custom project role only (no system role) keeps them a guest.
    expect(guestTier(null, 'guest')).toBe(true);
    // A stronger system role on the project is that role.
    expect(guestTier({ key: 'member' }, 'guest')).toBe(false);
    expect(guestTier({ key: 'manager' }, 'guest')).toBe(false);
  });
});

describe('the agent share warning (AD87)', () => {
  test('an agent with no role of its own is the top of the ladder: everyone below an owner warns', () => {
    expect(agentShareWarningFor('research', null, 'owner')).toBeNull();
    expect(agentShareWarningFor('research', null, 'admin')).toMatchObject({ code: 'agent_role_above_person', agent: 'research', agent_role: 'owner', person_role: 'admin' });
    expect(agentShareWarningFor('research', null, 'guest')).toMatchObject({ agent_role: 'owner', person_role: 'guest' });
  });

  test('an agent bound to a rung warns only for a person below it', () => {
    expect(agentShareWarningFor('research', 'member', 'member')).toBeNull();
    expect(agentShareWarningFor('research', 'member', 'manager')).toBeNull();
    expect(agentShareWarningFor('research', 'member', 'guest')).toMatchObject({ agent_role: 'member', person_role: 'guest' });
  });

  test('a person with no role in the workspace warns', () => {
    expect(agentShareWarningFor('research', 'guest', null)).toMatchObject({ person_role: null });
  });
});
