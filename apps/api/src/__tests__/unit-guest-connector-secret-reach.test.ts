/**
 * Drive-style Access Plan AD88, Strix finding 1: a guest is never part of
 * "everyone in the workspace", for connector accounts and secret values too.
 *
 * - A connector account or secret with no grant, or with a `project` grant,
 *   is open to every member. It reaches a guest only through a shared agent's
 *   session (the agent stands in). A guest who calls with no session reaches
 *   only a grant that names them or their team.
 * - The connector gateway refuses a guest's direct call (no session) to every
 *   workspace connector. The platform connectors and Kortix Vault keep their
 *   own rules.
 */
import { describe, expect, test } from 'bun:test';
import { audienceReachOf } from '../projects/lib/connection-audience';
import { secretReachOf } from '../projects/lib/secret-audience';
import { principalMayUseConnector } from '../connectors/principal-access';

const GUEST = '00000000-0000-4000-a000-0000000000b1';
const TEAM = '00000000-0000-4000-a000-0000000000b2';
const AGENT = '00000000-0000-4000-a000-0000000000b3';
const OTHER = '00000000-0000-4000-a000-0000000000b4';
const everyone = { principalType: 'project', principalId: 'any' };
const named = { principalType: 'user', principalId: GUEST };
const team = { principalType: 'group', principalId: TEAM };
const toOther = { principalType: 'user', principalId: OTHER };
const toAgent = { principalType: 'service_account', principalId: AGENT };

describe('connector account audience (AD88)', () => {
  test('a member reaches an ungranted or everyone account: open', () => {
    expect(audienceReachOf(undefined, GUEST, new Set(), null, false, false)).toBe('open');
    expect(audienceReachOf([everyone], GUEST, new Set(), null, false, false)).toBe('open');
  });

  test('a guest with no agent: an ungranted or everyone account is out', () => {
    expect(audienceReachOf(undefined, GUEST, new Set(), null, false, true)).toBe('out');
    expect(audienceReachOf([], GUEST, new Set(), null, false, true)).toBe('out');
    expect(audienceReachOf([everyone], GUEST, new Set(), null, false, true)).toBe('out');
    expect(audienceReachOf([everyone, toOther], GUEST, new Set(), null, false, true)).toBe('out');
  });

  test('a guest with no agent: an account shared with them or their team is in', () => {
    expect(audienceReachOf([named], GUEST, new Set(), null, false, true)).toBe('in');
    expect(audienceReachOf([everyone, team], GUEST, new Set([TEAM]), null, false, true)).toBe('in');
  });

  test("a guest's session of a shared agent: the agent stands in, open accounts reach", () => {
    expect(audienceReachOf(undefined, GUEST, new Set(), AGENT, false, true)).toBe('open');
    expect(audienceReachOf([everyone], GUEST, new Set(), AGENT, false, true)).toBe('open');
    expect(audienceReachOf([toAgent], GUEST, new Set(), AGENT, false, true)).toBe('agent');
  });
});

describe('secret audience (AD88)', () => {
  const direct = (personIsGuest: boolean) => ({ personId: GUEST, agentId: GUEST, groupIds: new Set<string>(), personIsGuest });

  test('a member who calls directly reaches an ungranted or everyone value: open', () => {
    expect(secretReachOf(undefined, direct(false))).toBe('open');
    expect(secretReachOf([everyone], direct(false))).toBe('open');
  });

  test('a guest who calls directly: an ungranted or everyone value is out', () => {
    expect(secretReachOf(undefined, direct(true))).toBe('out');
    expect(secretReachOf([], direct(true))).toBe('out');
    expect(secretReachOf([everyone], direct(true))).toBe('out');
  });

  test('a guest who calls directly: a value shared with them or their team reaches as person', () => {
    expect(secretReachOf([named], direct(true))).toBe('person');
    expect(secretReachOf([team], { ...direct(true), groupIds: new Set([TEAM]) })).toBe('person');
  });
});

describe('the gateway connector gate (AD88)', () => {
  const guestDirect = { agentGrant: null, subject: { userId: GUEST, groupIds: [], guest: true }, sessionId: null };

  test("a member's direct call reaches a workspace connector", () => {
    expect(principalMayUseConnector({ ...guestDirect, subject: { ...guestDirect.subject, guest: false } }, 'example-crm')).toBe(true);
  });

  test("a guest's direct call reaches no workspace connector", () => {
    expect(principalMayUseConnector(guestDirect, 'example-crm')).toBe(false);
    expect(principalMayUseConnector(guestDirect, 'kortix_slack')).toBe(false);
  });

  test("a guest's direct call keeps the Kortix API (IAM's guest tier decides each call)", () => {
    expect(principalMayUseConnector(guestDirect, 'kortix')).toBe(true);
  });

  test("Strix review 9: Kortix Toolbox (workspace-billed, no person rule) is closed to a guest alone, open to a guest's shared agent", () => {
    expect(principalMayUseConnector(guestDirect, 'kortix_toolbox')).toBe(false);
    expect(principalMayUseConnector({ ...guestDirect, subject: { ...guestDirect.subject, sessionStandsIn: false }, sessionId: 'sess-1' }, 'kortix_toolbox')).toBe(false);
    const standsIn = { ...guestDirect.subject, sessionStandsIn: true };
    expect(principalMayUseConnector({ ...guestDirect, subject: standsIn, sessionId: 'sess-1', agentGrant: { agent: 'worker', connectors: [] } as never }, 'kortix_toolbox')).toBe(true);
    expect(principalMayUseConnector({ ...guestDirect, subject: { ...guestDirect.subject, guest: false } }, 'kortix_toolbox')).toBe(true);
  });

  test("a guest's session of a shared agent keeps the agent's connectors", () => {
    const grant = { agent: 'worker', connectors: ['example-crm'] } as never;
    const standsIn = { ...guestDirect.subject, sessionStandsIn: true };
    expect(principalMayUseConnector({ ...guestDirect, subject: standsIn, sessionId: 'sess-1', agentGrant: grant }, 'example-crm')).toBe(true);
  });

  test("Strix review 7: a guest's session of an agent they may no longer run (or with no verdict) reaches no workspace connector", () => {
    const grant = { agent: 'worker', connectors: ['example-crm'] } as never;
    for (const subject of [{ ...guestDirect.subject, sessionStandsIn: false }, guestDirect.subject]) {
      expect(principalMayUseConnector({ ...guestDirect, subject, sessionId: 'sess-1', agentGrant: grant }, 'example-crm')).toBe(false);
    }
  });
});
