/**
 * A session's view of the config with `path_access` on (Drive-style Access
 * Plan A5.1, config-releases/view.ts): which files a principal reads, and the
 * key every release cache of its view carries. Pure: no database, no volume.
 * Every id and path is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import type { FolderGrant } from '../drives/folders';
import { SLUG_RE } from '@kortix/manifest-schema';
import { PromptDeliveryRefused, throwIfPromptRefused } from '../projects/session-lifecycle/prompt-delivery-refusal';
import { cutViewGovernance } from './builder';
import { LEDGER_VARIANT_MAX_LENGTH, ledgerVariant } from './desired';
import { viewSessionAgent, viewVariantFor, type DeclaredAgentRoster } from './session-agent';
import {
  agentViewFacts,
  AGENT_SWITCH_NEEDS_NEW_SESSION,
  AGENT_SWITCH_NEEDS_NEW_SESSION_CODE,
  CLONE_NEEDS_WHOLE_CONFIG_READ,
  pathAccessOn,
  VIEW_SHIPS_USE_SET,
  viewKey,
  viewOf,
  viewPrincipalOf,
  viewAgentSwitchRefusal,
  viewReadsWholeConfig,
  type ConfigViewFacts,
} from './view';

const AGENT_SA = '00000000-0000-4000-8000-0000000000a1';
const OWNER = '00000000-0000-4000-8000-0000000000b1';

function grant(path: string, level: FolderGrant['level'], principalId = AGENT_SA, principalType: FolderGrant['principalType'] = 'agent'): FolderGrant {
  return { grantId: `${principalId}:${path}:${level}`, path, level, principalType, principalId, source: 'manual' } as FolderGrant;
}

function facts(over: Partial<ConfigViewFacts> = {}): ConfigViewFacts {
  return { root: 'kortix.yaml', principal: { kind: 'agent', agent: 'alpha' }, seeded: false, writes: new Set(), grants: [], ...over };
}

const FILES = ['kortix.yaml', 'AGENTS.md', 'agents/alpha.yaml', 'agents/beta.yaml', 'skills/research/SKILL.md', 'notes/plan.md', 'notes/private.md'];
const readSet = (f: ConfigViewFacts) => FILES.filter((path) => viewOf(f).readable(path));

describe('the view key', () => {
  test('is stable: the order the grants were read in, and duplicates, change nothing', () => {
    const a = facts({ grants: [grant('/Config/notes', 'read'), grant('/Skills', 'write')] });
    const b = facts({ grants: [grant('/Skills', 'write'), grant('/Config/notes', 'read'), grant('/Config/notes', 'read')] });
    expect(viewKey(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(viewKey(b)).toBe(viewKey(a));
    expect(viewOf(b).key).toBe(viewKey(a));
  });

  test('moves with every fact: a level, a path, the principal, the seed marker, an allowed action, the root', () => {
    const base = facts({ grants: [grant('/Config/notes', 'read')] });
    const moved = [
      facts({ grants: [grant('/Config/notes', 'write')] }),
      facts({ grants: [grant('/Config/notes/plan.md', 'read')] }),
      facts({ grants: [grant('/Config/notes', 'read')], principal: { kind: 'agent', agent: 'beta' } }),
      facts({ grants: [grant('/Config/notes', 'read')], seeded: true }),
      facts({ grants: [grant('/Config/notes', 'read')], writes: new Set(['project.file.write']) }),
      facts({ grants: [grant('/Config/notes', 'read')], root: 'config/kortix.yaml' }),
    ].map(viewKey);
    expect(new Set([viewKey(base), ...moved]).size).toBe(moved.length + 1);
  });
});

describe('seeded vs unseeded', () => {
  test("unseeded: PR3's live agent rule reads every config file, a grant or none", () => {
    expect(readSet(facts())).toEqual(FILES);
    expect(readSet(facts({ grants: [grant('/Config/notes/plan.md', 'read')] }))).toEqual(FILES);
  });

  test('seeded: the agent reads only what its grants cover', () => {
    expect(readSet(facts({ seeded: true }))).toEqual([]);
    expect(readSet(facts({ seeded: true, grants: [grant('/Config/notes', 'read')] }))).toEqual(['notes/plan.md', 'notes/private.md']);
    expect(readSet(facts({ seeded: true, grants: [grant('/Agents/alpha.yaml', 'manage'), grant('/Skills', 'read')] }))).toEqual([
      'agents/alpha.yaml',
      'skills/research/SKILL.md',
    ]);
  });

  test('the seed marker is the project metadata `path_access_seed` (PR6b writes it); no marker is unseeded; no allowed action yet', async () => {
    expect(await agentViewFacts({ projectId: AGENT_SA, metadata: {} }, 'alpha')).toEqual({ seeded: false, writes: new Set() });
    expect(await agentViewFacts({ projectId: AGENT_SA, metadata: { path_access_seed: null } }, 'alpha')).toMatchObject({ seeded: false });
    expect(await agentViewFacts({ projectId: AGENT_SA, metadata: { path_access_seed: { version: 1, at: '2026-12-10T00:00:00Z' } } }, 'alpha')).toMatchObject({
      seeded: true,
    });
  });
});

describe('a file grant', () => {
  test('opens that one file and no sibling', () => {
    const view = viewOf(facts({ seeded: true, grants: [grant('/Config/notes/plan.md', 'read')] }));
    expect(view.readable('notes/plan.md')).toBe(true);
    expect(view.readable('notes/private.md')).toBe(false);
    expect(view.readable('notes/plan.md.bak')).toBe(false);
  });

  test("a grant made to another principal is not this view's: the loader keeps only reaching grants, and the key holds them", () => {
    // `loadConfigView` keeps the grants that reach the principal; the pure view reads what it is given.
    const own = viewOf(facts({ seeded: true, grants: [grant('/Config/notes/plan.md', 'read')] }));
    const none = viewOf(facts({ seeded: true }));
    expect(own.key).not.toBe(none.key);
    expect(none.readable('notes/plan.md')).toBe(false);
  });
});

describe('the use set U always ships (OQ1 / AD31)', () => {
  test('the switch is on', () => {
    expect(VIEW_SHIPS_USE_SET).toBe(true);
  });

  test("an agent's view compile keeps its granted skills and tools whatever it reads, and drops every other name", () => {
    const compiled = JSON.stringify({
      agent: { alpha: { permission: { skill: { '*': 'deny', research: 'allow' } }, tools: { '*': false, report: true } } },
      skills: { research: 'skills/research', vault: 'skills/vault' },
      project_tools: { report: 'tools/report.ts', wipe: 'tools/wipe.ts' },
      manifest_issues: [
        { path: 'agents.alpha.model', message: 'own issue', severity: 'warning' },
        { path: 'agents.beta.prompt_file', message: 'another agent', severity: 'error' },
        { path: 'skills.vault', message: 'a dropped skill', severity: 'warning' },
        { path: 'skills.research', message: 'a kept skill', severity: 'warning' },
        { path: 'project', message: 'a root section', severity: 'warning' },
      ],
    });
    // The agent reads none of the files (a seeded agent with no grant): the cut takes no view.
    const cut = JSON.parse(cutViewGovernance(compiled, 'alpha', null)!);
    expect(cut.skills).toEqual({ research: 'skills/research' });
    expect(cut.project_tools).toEqual({ report: 'tools/report.ts' });
    expect(cut.manifest_issues.map((issue: { path: string }) => issue.path)).toEqual(['agents.alpha.model', 'skills.research', 'project']);
    expect(JSON.stringify(cut)).not.toContain('vault');
    expect(JSON.stringify(cut)).not.toContain('wipe');
    expect(JSON.stringify(cut)).not.toContain('agents.beta');
  });
});

describe('a workspace with no agents', () => {
  test('a session gets its owner’s view (`view:*`); My Kortix keeps its own variant; no agent and agents declared is `none`', () => {
    expect(viewVariantFor(null, { readable: true, governed: false })).toBe('view:*');
    expect(viewVariantFor('default', { readable: true, governed: false })).toBe('view:*');
    expect(viewVariantFor('alpha', { readable: true, governed: true })).toBe('view:alpha');
    expect(viewVariantFor(null, { readable: true, governed: true })).toBe('none');
    expect(viewVariantFor('mykortix', { readable: true, governed: true })).toBe('mykortix');
    expect(viewPrincipalOf('view:*', OWNER)).toEqual({ kind: 'owner', userId: OWNER });
    expect(viewPrincipalOf('view:alpha', OWNER)).toEqual({ kind: 'agent', agent: 'alpha' });
    expect(viewPrincipalOf('project', OWNER)).toBeNull();
  });

  test("the owner's view: the person's rule reads at read, and a grant of theirs is in the key", () => {
    const owner = facts({ principal: { kind: 'owner', userId: OWNER } });
    expect(readSet(owner)).toEqual(FILES);
    const granted = facts({ principal: { kind: 'owner', userId: OWNER }, grants: [grant('/Config/notes', 'write', OWNER, 'user')] });
    expect(viewKey(granted)).not.toBe(viewKey(owner));
    expect(viewOf(owner).principal).toBe(`owner:${OWNER}`);
  });

  test('`view:*` cuts the whole compile by what the owner reads', () => {
    const compiled = JSON.stringify({ agent: { build: {} }, skills: { research: 'skills/research', vault: 'skills/vault' } });
    const cut = JSON.parse(cutViewGovernance(compiled, null, (path) => path !== 'skills/vault/SKILL.md')!);
    expect(cut.skills).toEqual({ research: 'skills/research' });
  });
});

describe('the other named switches', () => {
  test('OQ2 / AD32: an agent switch needs a new session; the flag off, the same agent, `default` or none is no switch (no query)', async () => {
    expect(AGENT_SWITCH_NEEDS_NEW_SESSION).toBe(true);
    const off = { projectId: AGENT_SA, metadata: { experimental: { config_volume: true, path_access: false } } };
    expect(pathAccessOn(off)).toBe(false);
    expect(await viewAgentSwitchRefusal(off, 'alpha', 'beta')).toBeNull();
    const on = { projectId: AGENT_SA, metadata: { experimental: { config_volume: true, path_access: true }, default_agent: 'alpha' } };
    for (const requested of [null, '', 'default', 'alpha', ' alpha ']) expect(await viewAgentSwitchRefusal(on, 'alpha', requested)).toBeNull();
    // A session bound to `default` or to My Kortix holds no agent's view to keep.
    for (const sessionAgent of [null, 'default', 'mykortix']) expect(await viewAgentSwitchRefusal(on, sessionAgent, 'beta')).toBeNull();
  });

  test('OQ2 / AD32: a session keeps the agent it is bound to; `default` never follows the project default, a dropped agent is not re-pointed', () => {
    const roster: DeclaredAgentRoster = { enabled: ['alpha', 'beta'], defaultAgent: 'alpha', readable: true, governed: true, onlyDeclared: true };
    expect(viewSessionAgent('beta', roster)).toBe('beta');
    for (const bound of [null, undefined, '', 'default', ' default ']) expect(viewSessionAgent(bound, roster)).toBeNull();
    // The manifest dropped `gamma`: the flag-off resolver would re-point it to `alpha`.
    expect(viewSessionAgent('gamma', roster)).toBeNull();
    expect(viewVariantFor(viewSessionAgent('default', roster), roster)).toBe('none');
    // A workspace with no agents: the owner's view, whatever the binding.
    const ungoverned: DeclaredAgentRoster = { enabled: [], defaultAgent: null, readable: true, governed: false };
    expect(viewVariantFor(viewSessionAgent('default', ungoverned), ungoverned)).toBe('view:*');
  });

  test("OQ2 / AD32: the proxy's agent-switch 409 fails a prompt delivery; any other 409 stays retryable", async () => {
    const refusal = (body: unknown) => new Response(JSON.stringify(body), { status: 409, headers: { 'content-type': 'application/json' } });
    const thrown = await throwIfPromptRefused(refusal({ error: 'Start a new session.', code: AGENT_SWITCH_NEEDS_NEW_SESSION_CODE })).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(PromptDeliveryRefused);
    expect([(thrown as PromptDeliveryRefused).status, (thrown as PromptDeliveryRefused).code]).toEqual([409, AGENT_SWITCH_NEEDS_NEW_SESSION_CODE]);
    expect(await throwIfPromptRefused(refusal({ error: 'busy', code: 'SESSION_BUSY' }))).toBeUndefined();
  });

  test('OQ3 / AD33: a clone needs read on /Agents, /Skills and /Config', () => {
    expect(CLONE_NEEDS_WHOLE_CONFIG_READ).toBe(true);
    expect(viewReadsWholeConfig(viewOf(facts()), 'kortix.yaml')).toBe(true);
    const all = [grant('/Agents', 'read'), grant('/Skills', 'read'), grant('/Config', 'read')];
    expect(viewReadsWholeConfig(viewOf(facts({ seeded: true, grants: all })), 'kortix.yaml')).toBe(true);
    expect(viewReadsWholeConfig(viewOf(facts({ seeded: true, grants: all.slice(0, 2) })), 'kortix.yaml')).toBe(false);
    expect(viewReadsWholeConfig(viewOf(facts({ seeded: true, grants: [grant('/Agents', 'read'), grant('/Skills', 'read'), grant('/Config/notes', 'read')] })), 'kortix.yaml')).toBe(false);
    // A nested root: its agent folder sits beside it.
    expect(viewReadsWholeConfig(viewOf(facts({ seeded: true, root: 'config/kortix.yaml', grants: all })), 'config/kortix.yaml')).toBe(true);
  });
});

describe('the ledger variant fits `config_releases.variant` (varchar 255)', () => {
  const KEY = 'f'.repeat(64);
  test('the longest legal agent name: `view:<128 characters>#<key>`, as is', () => {
    const longest = `a${'b'.repeat(127)}`;
    expect(SLUG_RE.test(longest)).toBe(true);
    expect(SLUG_RE.test(`${longest}c`)).toBe(false);
    const variant = ledgerVariant(`view:${longest}`, false, { key: KEY });
    expect(variant).toBe(`view:${longest}#${KEY}`);
    expect(variant.length).toBe(198);
    expect(variant.length).toBeLessThanOrEqual(LEDGER_VARIANT_MAX_LENGTH);
  });

  test('a longer stored `agent_name` (no manifest rule binds it) ships its sha256: at most 255, one per name', () => {
    const long = ledgerVariant(`view:${'x'.repeat(300)}`, true, { key: KEY });
    expect(long).toMatch(/^view:sha256:[0-9a-f]{64}#f{64}$/);
    expect(long.length).toBeLessThanOrEqual(LEDGER_VARIANT_MAX_LENGTH);
    expect(ledgerVariant(`view:${'x'.repeat(300)}`, false, { key: KEY })).toBe(long);
    expect(ledgerVariant(`view:${'y'.repeat(300)}`, true, { key: KEY })).not.toBe(long);
  });

  test('flag off: the variants of today', () => {
    expect(ledgerVariant('project', true)).toBe('project');
    expect(ledgerVariant(`agent:${'a'.repeat(128)}`, false)).toBe(`agent:${'a'.repeat(128)}#governance-only`);
  });
});
