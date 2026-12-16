/**
 * Agent roles and Kortix permission rules (Drive-style Access Plan, decisions
 * AD86 and AD95). Maps to spec §5 IAM-70..IAM-74.
 *
 * AD86: every agent holds a workspace role, like a person. `agent-default`
 * ("Default for agents") is the reach of an agent nobody gave a role; the
 * `agent-role-backfill` job writes that row for every such agent, so nothing
 * changes (IAM-70). An agent may hold `admin` (IAM-71). With `path_access` on,
 * a new agent starts as `member`; with it off, as before, with no role
 * (IAM-72).
 *
 * AD95: `kortix_permissions` leaves the agent file. A list still reads, with a
 * deprecation warning, and decides exactly as before (IAM-73); a save writes
 * the rules into `policy_sets.kortix` (IAM-74).
 *
 * Every name, email and value here is synthetic.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { flow } from '../core/flow';
import type { FlowContext, Principal } from '../core/types';
import { CliSandbox } from '../fixtures/cli';
import { AgentPrincipalsWorld, type AgentSession, assertDenial, git, openWorld } from '../fixtures/agent-principals';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';

const ASSIGNMENTS = '/v1/accounts/:accountId/iam/assignments';
const ASSIGNMENT = '/v1/accounts/:accountId/iam/assignments/:assignmentId';
const ROLES = '/v1/accounts/:accountId/iam/roles';
const AGENT_CONFIG = '/v1/workspaces/:projectId/agents/:agentName/config';
const AGENT_GRANTS = '/v1/workspaces/:projectId/agents/:agentName/grants';
const VALIDATE = '/v1/workspaces/:projectId/manifest/validate';
const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';

type RoleRow = { assignment_id: string; role_key: string; scope_type: string; source: string; object_type: string | null };
type Issue = { path: string; message: string; severity: 'error' | 'warning'; fix?: string };

const fail = (what: string, got: unknown): never => {
  throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};

/** A kortix.yaml whose agents are `blocks` (each one YAML block, indented four spaces), every one with every tool. */
const manifestOf = (name: string, blocks: Record<string, string>): string =>
  `project:\n  name: example-org-${name}\ndefault_agent: kortix\nagents:\n  kortix:\n    tools: "*"\n` +
  Object.entries(blocks).map(([agent, body]) => `  ${agent}:\n    tools: "*"\n${body}`).join('');

/** The role rows (no object grant) the agent's service account holds. */
async function rolesOf(world: AgentPrincipalsWorld, agent: string): Promise<RoleRow[]> {
  const serviceAccountId = await world.serviceAccountId(agent);
  const r = await world.owner.get(ASSIGNMENTS, {
    params: { accountId: world.accountId },
    query: { principal_type: 'service_account', principal_id: serviceAccountId },
  });
  r.status(200);
  return r.json<{ assignments: RoleRow[] }>().assignments.filter((row) => row.object_type === null);
}

/** Give `agent` the role `roleKey`: at the workspace, or on the account (`admin`). Returns the assignment id. */
async function giveRole(
  ctx: FlowContext,
  world: AgentPrincipalsWorld,
  by: Principal,
  agent: string,
  roleKey: string,
  scope: 'project' | 'account' = 'project',
): Promise<string> {
  const serviceAccountId = await world.serviceAccountId(agent);
  const r = await ctx.client.as(by).post(
    ASSIGNMENTS,
    {
      principal_type: 'service_account',
      principal_id: serviceAccountId,
      role_key: roleKey,
      scope_type: scope,
      ...(scope === 'project' ? { scope_id: world.projectId } : {}),
    },
    { params: { accountId: world.accountId } },
  );
  r.status(201);
  return r.json<{ assignment_id: string }>().assignment_id;
}

/** Poll `probe` for up to 20 s: an IAM cache of another API process can hold the old answer for 15 s. */
async function eventually(description: string, probe: () => Promise<{ ok: boolean; detail: string }>): Promise<void> {
  const deadline = Date.now() + 20_000;
  let detail = '';
  while (Date.now() < deadline) {
    const result = await probe();
    if (result.ok) return;
    detail = result.detail;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`${description} did not hold within 20 s: ${detail}`);
}

/** The kortix.yaml on the default branch of the flow's local repository. */
async function manifestOnMain(world: AgentPrincipalsWorld): Promise<string> {
  const repo = await world.localRepoPath();
  if (!repo) throw new Error('the project has no local repository');
  return git(['--git-dir', repo, 'show', 'main:kortix.yaml']);
}

const sessionsOf = (s: AgentSession, projectId: string) => s.client.get('/v1/workspaces/:projectId/sessions', { params: { projectId } });
const filesOf = (s: AgentSession, projectId: string) => s.client.get('/v1/workspaces/:projectId/files', { params: { projectId } });
const secretsOf = (s: AgentSession, projectId: string) => s.client.get('/v1/workspaces/:projectId/secrets', { params: { projectId } });
const setSecret = (s: AgentSession, projectId: string, name: string) =>
  s.client.post('/v1/workspaces/:projectId/secrets', { name, value: 'synthetic-value' }, { params: { projectId } });

// ── IAM-70 — an agent with no role keeps its exact Kortix API access ─────────
flow(
  'IAM-70',
  {
    domain: 'iam',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      `GET ${ROLES}`,
      `GET ${ASSIGNMENTS}`,
      `POST ${ASSIGNMENTS}`,
      `DELETE ${ASSIGNMENT}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/files',
      'GET /v1/workspaces/:projectId/sessions',
      'GET /v1/workspaces/:projectId/secrets',
      'POST /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const p = project.id;
    const given: string[] = [];
    try {
      await ctx.step('GET /iam/roles lists the system role `agent-default` the migration adds: project scope, named "Agent default"', async () => {
        const r = await world.owner.get(ROLES, { params: { accountId: team.id } });
        r.status(200);
        const role = r.json<{ roles: Array<{ key: string; resource_type: string; is_system: boolean; name: string }> }>().roles.find((x) => x.key === 'agent-default');
        if (!role?.is_system || role.resource_type !== 'project' || role.name !== 'Agent default') fail('the agent-default system role', role);
      });

      await ctx.step('commit `auditor` (kortix_permissions [workspace.file.read, workspace.session.read]) and `steward` ("*"); neither holds a role row', async () => {
        await world.writeManifest(manifestOf('iam70', {
          auditor: '    kortix_permissions: [workspace.file.read, workspace.session.read]\n',
          steward: '    kortix_permissions: "*"\n',
        }));
        for (const agent of ['auditor', 'steward']) {
          const rows = await rolesOf(world, agent);
          if (rows.length !== 0) fail(`${agent} holds no role row`, rows);
        }
      });
      const auditor = await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER });
      const steward = await world.mintAgentSession({ agent: 'steward', launcher: ctx.P.OWNER });

      const sameAnswers = async (label: string) => {
        (await filesOf(auditor, p)).status(200);
        (await sessionsOf(auditor, p)).status(200);
        assertDenial(await secretsOf(auditor, p), 'agent_scope_insufficient', 'project.secret.read');
        (await setSecret(steward, p, `IAM70_${label}`)).status(200);
      };

      await ctx.step('with no role: auditor reads files and sessions → 200, lists secrets → 403 agent_scope_insufficient; steward sets a secret → 200', async () => {
        await sameAnswers('BEFORE');
      });

      await ctx.step('the backfill row: the owner gives both agents `agent-default` at the workspace → 201 each; the read-back lists it at the workspace', async () => {
        for (const agent of ['auditor', 'steward']) {
          given.push(await giveRole(ctx, world, ctx.P.OWNER, agent, 'agent-default'));
          const rows = await rolesOf(world, agent);
          if (rows.length !== 1 || rows[0]!.role_key !== 'agent-default' || rows[0]!.scope_type !== 'project') fail(`${agent} holds agent-default`, rows);
        }
      });

      await ctx.step('with `agent-default`: the same answers, and the secrets refusal stays agent_scope_insufficient (no role ceiling applies)', async () => {
        await sameAnswers('AFTER');
      });

      await ctx.step('cleanup: the owner revokes both rows → 200; the agents hold no role row again', async () => {
        for (const assignmentId of given.splice(0)) {
          (await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId } })).status([200, 204]);
        }
        for (const agent of ['auditor', 'steward']) if ((await rolesOf(world, agent)).length !== 0) fail(`${agent} holds no role row`, agent);
      });
    } finally {
      for (const assignmentId of given) await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId } }).catch(() => undefined);
      await world.close();
    }
  },
);

// ── IAM-71 — an admin agent does what a member agent is refused ──────────────
flow(
  'IAM-71',
  {
    domain: 'iam',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      `GET ${ASSIGNMENTS}`,
      `POST ${ASSIGNMENTS}`,
      `DELETE ${ASSIGNMENT}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/sessions',
      'POST /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const p = project.id;
    const given: string[] = [];
    try {
      await ctx.step('commit `boss` and `clerk`, both with every Kortix permission (`policy_sets.kortix` Allow on workspace.*)', async () => {
        const every = '    policy_sets:\n      kortix:\n        policies:\n          - { match: "workspace.*", action: always_run }\n';
        await world.writeManifest(manifestOf('iam71', { boss: every, clerk: every }));
      });

      await ctx.step('the owner gives boss the account role `admin` (scope account) → 201 and clerk the workspace role `member` → 201; the read-back lists each', async () => {
        given.push(await giveRole(ctx, world, ctx.P.OWNER, 'boss', 'admin', 'account'));
        given.push(await giveRole(ctx, world, ctx.P.OWNER, 'clerk', 'member'));
        const boss = await rolesOf(world, 'boss');
        if (boss.length !== 1 || boss[0]!.role_key !== 'admin' || boss[0]!.scope_type !== 'account') fail('boss holds admin on the account', boss);
        const clerk = await rolesOf(world, 'clerk');
        if (clerk.length !== 1 || clerk[0]!.role_key !== 'member' || clerk[0]!.scope_type !== 'project') fail('clerk holds member at the workspace', clerk);
      });

      await ctx.step('no agent owns the workspace: the account role `owner` for clerk → 400; clerk still holds only member', async () => {
        const serviceAccountId = await world.serviceAccountId('clerk');
        (await world.owner.post(ASSIGNMENTS, { principal_type: 'service_account', principal_id: serviceAccountId, role_key: 'owner', scope_type: 'account' }, { params: { accountId: team.id } }))
          .status(400);
        const clerk = await rolesOf(world, 'clerk');
        if (clerk.length !== 1 || clerk[0]!.role_key !== 'member') fail('clerk holds only member', clerk);
      });

      const boss = await world.mintAgentSession({ agent: 'boss', launcher: ctx.P.OWNER });
      const clerk = await world.mintAgentSession({ agent: 'clerk', launcher: ctx.P.OWNER });

      await ctx.step('an admin action (set a secret, project.secret.write): boss → 200; clerk → 403 agent_ceiling_insufficient naming project.secret.write', async () => {
        await eventually('boss sets a secret', async () => {
          const r = await setSecret(boss, p, 'IAM71_BOSS');
          return { ok: r.statusCode === 200, detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        await eventually('clerk is capped by member', async () => {
          const r = await setSecret(clerk, p, 'IAM71_CLERK');
          return { ok: r.statusCode === 403 && r.json<{ code?: string }>().code === 'agent_ceiling_insufficient', detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        assertDenial(await setSecret(clerk, p, 'IAM71_CLERK'), 'agent_ceiling_insufficient', 'project.secret.write');
      });

      await ctx.step('inside member: clerk lists sessions → 200', async () => {
        (await sessionsOf(clerk, p)).status(200);
      });

      await ctx.step('cleanup: the owner revokes both roles → 200; neither agent holds a role row', async () => {
        for (const assignmentId of given.splice(0)) {
          (await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId } })).status([200, 204]);
        }
        for (const agent of ['boss', 'clerk']) if ((await rolesOf(world, agent)).length !== 0) fail(`${agent} holds no role row`, agent);
      });
    } finally {
      for (const assignmentId of given) await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId } }).catch(() => undefined);
      await world.close();
    }
  },
);

// ── IAM-72 — with path_access on, a new agent is a member ────────────────────
flow(
  'IAM-72',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 300_000,
    routes: [
      `POST ${IMPORT}`,
      `PUT ${FEATURES}`,
      `GET ${ASSIGNMENTS}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'POST /v1/workspaces/:projectId/config/changes',
    ],
  },
  async (ctx) => {
    const { project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const cli = new CliSandbox('iam72-owner');
    const at = ['--workspace', project.id];
    const agentFile = (name: string) => ['agents:', `  ${name}:`, '    description: A synthetic agent.', '    tools: "*"', ''].join('\n');
    const push = async (name: string) => {
      mkdirSync(join(cli.cwd, 'cfg', 'agents'), { recursive: true });
      writeFileSync(join(cli.cwd, 'cfg', 'agents', `${name}.yaml`), agentFile(name));
      const r = await cli.run(['config', 'push', 'cfg', '-m', `Add ${name}`, ...at]);
      if (r.exitCode !== 0 || !r.stdout.includes('Saved version')) fail(`kortix config push saves ${name}`, r.all);
    };
    try {
      await ctx.step('a split config (kortix.yaml imports agents/, agents/worker.yaml) is committed and imported; config_volume on, then path_access on → 200 each', async () => {
        await world.commitToMain({
          'kortix.yaml': ['project:', '  name: example-org-iam72', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
          'agents/worker.yaml': agentFile('worker'),
        }, 'ke2e: a split config');
        (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
      });

      await ctx.step('the owner logs in to the real CLI and runs kortix config pull cfg → exit 0', async () => {
        const login = await cli.login(await ctx.fixtures.pat({ name: ctx.fixtures.name('cli-iam72') }), { noProject: true });
        if (login.exitCode !== 0) fail('the owner logs in', login.all);
        const pulled = await cli.run(['config', 'pull', 'cfg', ...at]);
        if (pulled.exitCode !== 0) fail('kortix config pull', pulled.all);
      });

      await ctx.step('the owner adds agents/ranger.yaml and runs kortix config push → exit 0, Saved version', async () => {
        await push('ranger');
      });

      await ctx.step("ranger holds one role row: `member` at the workspace, source system; worker, declared before, holds none (it reads as Default for agents)", async () => {
        const ranger = await rolesOf(world, 'ranger');
        if (ranger.length !== 1 || ranger[0]!.role_key !== 'member' || ranger[0]!.scope_type !== 'project' || ranger[0]!.source !== 'system') {
          fail('ranger holds member at the workspace, set by Kortix', ranger);
        }
        const worker = await rolesOf(world, 'worker');
        if (worker.length !== 0) fail('worker holds no role row', worker);
      });

      await ctx.step('path_access off: the operator resets it → 200; agents/scout.yaml and kortix config push → exit 0; scout holds no role row, as every new agent did before', async () => {
        (await operator.put(FEATURES, { feature: 'path_access', enabled: null }, { params: { id: project.id } })).status(200);
        await push('scout');
        const scout = await rolesOf(world, 'scout');
        if (scout.length !== 0) fail('scout holds no role row', scout);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      cli.dispose();
      await world.close();
    }
  },
);

// ── IAM-73 — an old kortix_permissions list: a warning, the same answers ────
flow(
  'IAM-73',
  {
    domain: 'iam',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      `POST ${VALIDATE}`,
      `GET ${AGENT_CONFIG}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/sessions',
      'GET /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const p = project.id;
    const sandbox = new CliSandbox('iam73');
    const listForm = manifestOf('iam73', { auditor: '    kortix_permissions: [workspace.session.read]\n' });
    const ruleForm = manifestOf('iam73', {
      auditor: '    policy_sets:\n      kortix:\n        policies:\n          - { match: workspace.session.read, action: always_run }\n          - { match: "workspace.*", action: block }\n',
    });
    const answers = async (s: AgentSession) => {
      (await sessionsOf(s, p)).status(200);
      const refused = await secretsOf(s, p);
      assertDenial(refused, 'agent_scope_insufficient', 'project.secret.read');
      if (refused.json<{ operation?: string }>().operation !== 'secrets.list') fail('the refusal names secrets.list', refused.text());
    };
    try {
      await ctx.step('POST /manifest/validate on the list form → 200 valid, one warning at agents.auditor.kortix_permissions, fix agent-kortix-permissions', async () => {
        const r = await world.owner.post(VALIDATE, { raw: listForm }, { params: { projectId: p } });
        r.status(200).body().has('$.valid', true);
        const issues = r.json<{ issues: Issue[] }>().issues.filter((i) => i.path.startsWith('agents.auditor'));
        if (issues.length !== 1 || issues[0]!.severity !== 'warning' || issues[0]!.fix !== 'agent-kortix-permissions' || issues[0]!.path !== 'agents.auditor.kortix_permissions') {
          fail('one deprecation warning', issues);
        }
      });

      await ctx.step('the real CLI: kortix validate --json on the list form → exit 0 with the same warning; on the rule form → exit 0, no issue on auditor', async () => {
        sandbox.writeFile('kortix.yaml', listForm);
        const old = await sandbox.run(['validate', '--json', '--no-dockerfile-lint']);
        if (old.exitCode !== 0) fail('exit 0 on the list form', old.all);
        const report = JSON.parse(old.stdout.trim()) as { issues: Issue[] };
        if (!report.issues.some((i) => i.severity === 'warning' && i.path === 'agents.auditor.kortix_permissions' && i.fix === 'agent-kortix-permissions')) {
          fail('the CLI reports the deprecation warning', old.stdout.slice(0, 600));
        }
        sandbox.writeFile('kortix.yaml', ruleForm);
        const current = await sandbox.run(['validate', '--json', '--no-dockerfile-lint']);
        if (current.exitCode !== 0) fail('exit 0 on the rule form', current.all);
        const clean = (JSON.parse(current.stdout.trim()) as { issues: Issue[] }).issues.filter((i) => i.path.startsWith('agents.auditor'));
        if (clean.length !== 0) fail('no issue on the rule form', clean);
      });

      await ctx.step('commit the list form; GET the agent config → its Kortix permissions read [workspace.session.read]', async () => {
        await world.writeManifest(listForm);
        const config = await world.owner.get(AGENT_CONFIG, { params: { projectId: p, agentName: 'auditor' } });
        config.status(200);
        const permissions = config.json<{ block?: { kortix_permissions?: unknown } }>().block?.kortix_permissions;
        if (JSON.stringify(permissions) !== JSON.stringify(['workspace.session.read'])) fail('the permissions read back', permissions);
      });

      await ctx.step('a session of the list form: sessions → 200, secrets → 403 agent_scope_insufficient naming secrets.list', async () => {
        await answers(await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER }));
      });

      await ctx.step('commit the rule form; a new session gets the same answers', async () => {
        await world.writeManifest(ruleForm);
        await answers(await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER }));
      });
    } finally {
      sandbox.dispose();
      await world.close();
    }
  },
);

// ── IAM-74 — a save writes policy_sets.kortix ────────────────────────────────
flow(
  'IAM-74',
  {
    domain: 'iam',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      `PUT ${AGENT_CONFIG}`,
      `POST ${AGENT_GRANTS}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/sessions',
      'GET /v1/workspaces/:projectId/triggers',
      'GET /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const p = project.id;
    const auditorBlock = (text: string) => text.slice(text.indexOf('\n  auditor:'));
    try {
      await ctx.step('commit `auditor` with the old list kortix_permissions [workspace.session.read]', async () => {
        await world.writeManifest(manifestOf('iam74', { auditor: '    kortix_permissions: [workspace.session.read]\n' }));
      });

      await ctx.step('the owner saves auditor with kortix_permissions [workspace.session.read, workspace.trigger.read] → 200; kortix.yaml on main holds them as Allow rules in policy_sets.kortix, then Block on workspace.*, and no kortix_permissions key', async () => {
        const r = await world.owner.put(
          AGENT_CONFIG,
          { kortix_permissions: ['workspace.session.read', 'workspace.trigger.read'] },
          { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 },
        );
        r.status(200);
        const block = auditorBlock(await manifestOnMain(world));
        if (block.includes('kortix_permissions')) fail('no kortix_permissions key', block);
        const order = ['match: workspace.session.read', 'match: workspace.trigger.read', 'match: workspace.*'].map((m) => block.indexOf(m));
        if (!/policy_sets:\s*\n\s+kortix:\s*\n\s+policies:/.test(block) || order.some((i) => i < 0) || !(order[0]! < order[1]! && order[1]! < order[2]!)) {
          fail('the rules in policy_sets.kortix, in order', block);
        }
        if (!/match: workspace\.\*\s*\n\s+action: block/.test(block)) fail('the last rule blocks workspace.*', block);
      });

      await ctx.step('POST /agents/auditor/grants {kind: kortix_permissions, item: workspace.agent.read} → 200; main gains its Allow rule before the Block rule', async () => {
        const r = await world.owner.post(AGENT_GRANTS, { kind: 'kortix_permissions', item: 'workspace.agent.read' }, { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 });
        r.status(200);
        const block = auditorBlock(await manifestOnMain(world));
        const allow = block.indexOf('match: workspace.agent.read');
        if (allow < 0 || allow > block.indexOf('match: workspace.*') || block.includes('kortix_permissions')) fail('the new Allow rule before the Block rule', block);
      });

      await ctx.step('a people-only permission is refused: grants {item: workspace.token.create} → 409 agent_human_only_action; main is unchanged', async () => {
        const before = await manifestOnMain(world);
        (await world.owner.post(AGENT_GRANTS, { kind: 'kortix_permissions', item: 'workspace.token.create' }, { params: { projectId: p, agentName: 'auditor' } }))
          .status(409).body().has('$.code', 'agent_human_only_action');
        if ((await manifestOnMain(world)) !== before) fail('main is unchanged', 'it moved');
      });

      await ctx.step("the saved rules decide: auditor's next session lists sessions and triggers → 200, secrets → 403 agent_scope_insufficient", async () => {
        await world.adoptManifestHead();
        const s = await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER });
        (await sessionsOf(s, p)).status(200);
        (await s.client.get('/v1/workspaces/:projectId/triggers', { params: { projectId: p } })).status(200);
        assertDenial(await secretsOf(s, p), 'agent_scope_insufficient', 'project.secret.read');
      });
    } finally {
      await world.close();
    }
  },
);
