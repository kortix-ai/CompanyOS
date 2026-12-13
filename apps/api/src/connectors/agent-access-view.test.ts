import { describe, expect, test } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import { agentAccessCell, type AccessAccount } from './agent-access-view';

const sales: AccessAccount = { connection_id: 'c-sales', label: 'Sales team', owner_type: 'project', is_default: true };
const marko: AccessAccount = { connection_id: 'c-marko', label: "Marko's inbox", owner_type: 'member', is_default: false };
const gmail = { slug: 'gmail', name: 'Gmail', policy_sets: ['send', 'read_only'] };

describe('agentAccessCell', () => {
  test('access rows: each account with its own rule set; runs as the default row', () => {
    const grant: AgentGrant = {
      agent: 'worker',
      permissions: 'all',
      connectors: [],
      connectorAccess: [
        { slug: 'gmail', connectionId: 'c-sales', policySet: 'send', isDefault: true },
        { slug: 'gmail', connectionId: 'c-marko', policySet: 'read_only', isDefault: false },
      ],
    };
    const cell = agentAccessCell(gmail, grant, [sales, marko], []);
    expect(cell.source).toBe('access');
    expect(cell.granted).toBe(true);
    expect(cell.accounts.map((a) => [a.label, a.policy_set, a.default])).toEqual([
      ['Sales team', 'send', true],
      ["Marko's inbox", 'read_only', false],
    ]);
    expect(cell.runs_as).toEqual({ connection_id: 'c-sales', label: 'Sales team' });
    expect(cell.problem).toBeNull();
  });

  test('access rows with no default and several accounts: ask each time', () => {
    const grant: AgentGrant = {
      agent: 'worker',
      permissions: 'all',
      connectors: [],
      connectorAccess: [
        { slug: 'gmail', connectionId: 'c-sales', policySet: null, isDefault: false },
        { slug: 'gmail', connectionId: 'c-marko', policySet: null, isDefault: false },
      ],
    };
    const cell = agentAccessCell(gmail, grant, [sales, marko], []);
    expect(cell.runs_as).toBeNull();
    expect(cell.problem).toBe('ask_each_time');
  });

  test('kortix.yaml grant: the accounts it reaches, under the manifest set', () => {
    const grant: AgentGrant = { agent: 'worker', permissions: 'all', connectors: ['gmail'], policySets: { gmail: 'read_only' } };
    const cell = agentAccessCell(gmail, grant, [sales, marko], [sales]);
    expect(cell.source).toBe('manifest');
    expect(cell.accounts.map((a) => [a.label, a.policy_set])).toEqual([['Sales team', 'read_only']]);
    expect(cell.runs_as?.label).toBe('Sales team');
  });

  test('granted with no account it can use, or a rule set the connector lacks', () => {
    const grant: AgentGrant = { agent: 'worker', permissions: 'all', connectors: ['gmail'], policySets: { gmail: 'gone' } };
    expect(agentAccessCell(gmail, grant, [sales], []).problem).toBe('rule_set_missing');
    const plain: AgentGrant = { agent: 'worker', permissions: 'all', connectors: ['gmail'] };
    expect(agentAccessCell(gmail, plain, [sales], []).problem).toBe('no_account');
  });

  test('not granted: no accounts, no problem', () => {
    const grant: AgentGrant = { agent: 'worker', permissions: 'all', connectors: [] };
    const cell = agentAccessCell(gmail, grant, [sales], [sales]);
    expect(cell).toMatchObject({ granted: false, source: 'none', accounts: [], runs_as: null, problem: null });
  });

  test('a built-in connector has no account: it runs as the caller', () => {
    const grant: AgentGrant = { agent: 'worker', permissions: 'all', connectors: [] };
    const cell = agentAccessCell({ slug: 'kortix_toolbox', name: 'Kortix Toolbox', policy_sets: [] }, grant, [], []);
    expect(cell).toMatchObject({ granted: true, source: 'built_in', accounts: [], problem: null, has_hidden_default: false });
  });

  test('has_hidden_default: the default row is an account the reader is not shown (AD53: only its owner moves it)', () => {
    const rows = (defaultId: string): AgentGrant => ({
      agent: 'worker',
      permissions: 'all',
      connectors: [],
      connectorAccess: [
        { slug: 'gmail', connectionId: 'c-sales', policySet: null, isDefault: defaultId === 'c-sales' },
        { slug: 'gmail', connectionId: 'c-hidden', policySet: 'read_only', isDefault: defaultId === 'c-hidden' },
      ],
    });
    // The reader sees the Sales team only; another member's private account is the default.
    const hidden = agentAccessCell(gmail, rows('c-hidden'), [sales], []);
    expect(hidden.accounts.map((a) => [a.label, a.default])).toEqual([['Sales team', false]]);
    expect(hidden.has_hidden_default).toBe(true);
    // Only that hidden account: still hidden.
    const only: AgentGrant = { ...rows('c-hidden'), connectorAccess: [{ slug: 'gmail', connectionId: 'c-hidden', policySet: null, isDefault: true }] };
    expect(agentAccessCell(gmail, only, [sales], [])).toMatchObject({ accounts: [], problem: 'no_account', has_hidden_default: true });
    // The default is shown, or the reader owns the private account: nothing hidden.
    expect(agentAccessCell(gmail, rows('c-sales'), [sales], []).has_hidden_default).toBe(false);
    expect(agentAccessCell(gmail, rows('c-hidden'), [sales, { ...marko, connection_id: 'c-hidden' }], []).has_hidden_default).toBe(false);
    // No access rows: kortix.yaml decides, nothing hidden.
    const manifest: AgentGrant = { agent: 'worker', permissions: 'all', connectors: ['gmail'] };
    expect(agentAccessCell(gmail, manifest, [sales], [sales]).has_hidden_default).toBe(false);
    expect(agentAccessCell(gmail, { agent: 'worker', permissions: 'all', connectors: [] }, [sales], []).has_hidden_default).toBe(false);
  });

  test('path_access on: a default the viewer does not see runs as another member\'s account, never "ask each time" (A7.7)', () => {
    const grant: AgentGrant = {
      agent: 'worker',
      permissions: 'all',
      connectors: [],
      connectorAccess: [
        { slug: 'gmail', connectionId: 'c-other', policySet: 'read_only', isDefault: true },
        { slug: 'gmail', connectionId: 'c-sales', policySet: 'send', isDefault: false },
      ],
    };
    // The viewer sees only the shared account; c-other is another member's private one.
    const cell = agentAccessCell(gmail, grant, [sales], [], new Set(['c-other']));
    expect(cell.accounts.map((a) => [a.label, a.default])).toEqual([['Sales team', false]]);
    expect(cell).toMatchObject({ runs_as: null, runs_as_hidden: true, problem: null, policy_set: 'read_only' });
    // Only the hidden account: still granted, no "no account".
    const only: AgentGrant = { ...grant, connectorAccess: [grant.connectorAccess![0]!] };
    expect(agentAccessCell(gmail, only, [sales], [], new Set(['c-other']))).toMatchObject({ accounts: [], runs_as: null, runs_as_hidden: true, problem: null });
    // Flag off (no hidden set): today's answer, with no new field.
    const off = agentAccessCell(gmail, grant, [sales], []);
    expect(off).toEqual({ ...off, runs_as: null, problem: 'ask_each_time' });
    expect('runs_as_hidden' in off).toBe(false);
  });
});
