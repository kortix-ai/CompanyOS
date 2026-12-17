/**
 * Guests, create permissions, the agent share warning and Apps shared with
 * agents (Drive-style Access Plan AD87–AD90). Maps to spec §5 (IAM-60..IAM-66)
 * and the Apps section (APP-30, APP-31).
 *
 * - AD88: Guest is a workspace role below Member. A guest uses only what is
 *   shared with them, is never part of "everyone in the workspace", lists no
 *   other member and creates nothing.
 * - AD89: with `path_access` on, `project.agent.create` and
 *   `project.connector.create` (members and up) create; the creator manages the
 *   new file only. With the flag off, creating stays a manager action.
 * - AD87: sharing an agent with a person below the agent's role answers 201
 *   with a `warning`; it never blocks.
 * - AD90: an App's restricted allow-list takes agents beside people and groups.
 *
 * Every fixture is synthetic (`example.test`, made-up names).
 */
import { flow } from '../core/flow';
import { fail } from '../core/expect';
import { waitFor } from '../core/poll';
import type { FlowContext, Principal } from '../core/types';
import { insertSession, openWorld } from '../fixtures/agent-principals';
import { setFeatureAsOperator } from '../fixtures/feature-flags';
import { asPlatformAdmin } from '../fixtures/enterprise-access';

const MEMBERS = '/v1/workspaces/:workspaceId/members';
const MEMBER = '/v1/workspaces/:workspaceId/members/:userId';
const DETAIL = '/v1/workspaces/:workspaceId/detail';
const GRANTS = '/v1/workspaces/:workspaceId/resource-grants';
const ASSIGNMENTS = '/v1/accounts/:workspaceId/iam/assignments';
const SESSIONS = '/v1/workspaces/:workspaceId/sessions';
const SESSION = '/v1/workspaces/:workspaceId/sessions/:sessionId';
const APPS = '/v1/workspaces/:workspaceId/apps';
const APP = '/v1/workspaces/:workspaceId/apps/:appId';
const APP_ACCESS = '/v1/workspaces/:workspaceId/apps/:appId/access';
const CONNECTORS = '/v1/connectors/projects/:workspaceId/connectors';
const CHANGES = '/v1/workspaces/:workspaceId/config/changes';
const VERSIONS = '/v1/workspaces/:workspaceId/config/versions';
const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const ACCESS = '/v1/drives/:driveId/access';

/** Two agents: `worker` (shared with the guest) and `scout` (shared with everyone). */
const TWO_AGENTS = [
  'project:',
  '  name: example-org-guests',
  'default_agent: worker',
  'agents:',
  '  worker:',
  '    description: Runs the shared work.',
  '    tools: "*"',
  '    kortix_permissions: [project.read]',
  '  scout:',
  '    description: Finds sources.',
  '    tools: "*"',
  '    kortix_permissions: [project.read]',
  '',
].join('\n');

/** The split config of the create flow: the root imports `agents/`, one agent per file. */
const SPLIT: Record<string, string> = {
  'kortix.yaml': ['project:', '  name: example-org-create', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
  'agents/worker.yaml': ['agents:', '  worker:', '    description: The sessions agent.', '    tools: "*"', '    kortix_permissions: [project.read]', ''].join('\n'),
};

const newAgent = (name: string, extra: string[] = [], description = 'Made by a member.') =>
  ['agents:', `  ${name}:`, `    description: ${description}`, '    tools: "*"', '    kortix_permissions: [project.read]', ...extra.map((line) => `    ${line}`), ''].join('\n');

type Client = ReturnType<FlowContext['client']['as']>;

/** A person moved on the ladder by the owner through the product route. */
async function setRole(owner: Client, workspaceId: string, userId: string, role: string) {
  return owner.patch(MEMBER, { role }, { params: { workspaceId, userId } });
}

/** The agents the caller may run: `/detail` narrows `config.agents` to them (the session start gate reads the same rule). */
async function runnableAgents(as: Client, workspaceId: string): Promise<string[]> {
  const r = (await as.get(DETAIL, { params: { workspaceId } })).status(200);
  return ((r.json<any>().config?.agents ?? []) as Array<{ name: string }>).map((a) => a.name).sort();
}

/** Each API process caches IAM reads for up to 15 s: poll a read until it holds. */
async function eventually<T>(read: () => Promise<T>, until: (value: T) => boolean, description: string): Promise<T> {
  return waitFor(read, { until, timeoutMs: 25_000, intervalMs: 1_000, description });
}

/**
 * AD88: the guest role is written only where `path_access` is on
 * (iam/guest-role.ts). The operator imports git's tip into the config volume
 * and turns `config_volume` on, which turns `path_access` on with it (A8.5).
 */
async function guestsAllowed(ctx: FlowContext, projectId: string): Promise<void> {
  (await asPlatformAdmin(ctx).post(IMPORT, undefined, { params: { id: projectId } })).status(200).body().has('$.status', 'imported');
  const flag = await setFeatureAsOperator(ctx, projectId, 'config_volume', true);
  if (!flag.enabled) fail('config_volume is on', flag);
}

flow(
  'IAM-60',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`POST ${MEMBERS}`, `GET ${MEMBERS}`, `PATCH ${MEMBER}`, `POST ${ASSIGNMENTS}`, `POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/workspaces'],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    const invitee = await ctx.fixtures.user({ label: 'GUEST-INVITE', noAccount: true });
    const member = await team.addMember('member');
    const roleOf = async (userId: string) =>
      (await owner.get(MEMBERS, { params: { workspaceId } })).status(200).json<any[]>().find((m) => m.user_id === userId)?.role;

    await ctx.step('path_access off: inviting a guest, PATCH {role: guest} and an IAM assignment of the guest role → 400 guest_needs_path_access each; nobody is a guest', async () => {
      (await owner.post(MEMBERS, { email: invitee.email, role: 'guest' }, { params: { workspaceId } })).status(400).body().has('$.code', 'guest_needs_path_access');
      (await setRole(owner, workspaceId, member.userId!, 'guest')).status(400).body().has('$.code', 'guest_needs_path_access');
      (await owner.post(
        ASSIGNMENTS,
        { principal_type: 'user', principal_id: member.userId, role_key: 'guest', scope_type: 'project', scope_id: project.id },
        { params: { workspaceId: team.id } },
      )).status(400).body().has('$.code', 'guest_needs_path_access');
      if ((await roleOf(member.userId!)) !== 'member') fail('the member stays a member', await roleOf(member.userId!));
      if ((await roleOf(invitee.userId!)) !== undefined) fail('the invitee is not added', await roleOf(invitee.userId!));
    });

    await ctx.step('the operator imports the config and turns config_volume on: path_access on → 200', async () => {
      await guestsAllowed(ctx, project.id);
    });

    await ctx.step('OWNER invites a person as guest (POST members {email, role: guest}) → 201; the member list shows them as guest', async () => {
      (await owner.post(MEMBERS, { email: invitee.email, role: 'guest' }, { params: { workspaceId } })).status(201);
      const role = await roleOf(invitee.userId!);
      if (role !== 'guest') fail('the invitee is a guest', role);
    });

    await ctx.step("the guest's GET /v1/workspaces lists the workspace with role guest", async () => {
      const rows = await eventually(
        async () => (await ctx.client.as(invitee).get('/v1/workspaces')).status(200).json<any>(),
        (body) => (body.workspaces ?? body).some((w: any) => (w.workspace_id ?? w.project_id) === workspaceId),
        'the workspace in the guest list',
      );
      const row = (rows.workspaces ?? rows).find((w: any) => (w.workspace_id ?? w.project_id) === workspaceId);
      if (row?.role !== 'guest') fail('the guest reads role guest', row);
    });

    await ctx.step('OWNER changes a member to guest (PATCH {role: guest}) → 200; read back guest; back to member → 200, read back member', async () => {
      (await setRole(owner, workspaceId, member.userId!, 'guest')).status(200);
      if ((await roleOf(member.userId!)) !== 'guest') fail('the member is a guest now', await roleOf(member.userId!));
      (await setRole(owner, workspaceId, member.userId!, 'member')).status(200);
      if ((await roleOf(member.userId!)) !== 'member') fail('the person is a member again', await roleOf(member.userId!));
    });

    await ctx.step('an unknown role → 400; the guest inviting someone → 403; nothing changes', async () => {
      (await setRole(owner, workspaceId, member.userId!, 'visitor')).status(400);
      (await ctx.client.as(invitee).post(MEMBERS, { email: `ke2e-${Date.now().toString(36)}@example.test`, role: 'guest' }, { params: { workspaceId } })).status(403);
      if ((await roleOf(member.userId!)) !== 'member') fail('the member keeps member', await roleOf(member.userId!));
    });

    await ctx.step('cleanup: OWNER removes the guest → 200', async () => {
      (await owner.del(MEMBER, { params: { workspaceId, userId: invitee.userId! } })).status([200, 204]);
    });
  },
);

flow(
  'IAM-61',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`GET ${MEMBERS}`, `PATCH ${MEMBER}`],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    const guest = await team.addMember('member');
    const other = await team.addMember('member');

    await ctx.step('path_access on; OWNER makes one member a guest → 200', async () => {
      await guestsAllowed(ctx, project.id);
      (await setRole(owner, workspaceId, guest.userId!, 'guest')).status(200);
    });

    await ctx.step("OWNER's member list holds the owner, the guest and the other member", async () => {
      const ids = (await owner.get(MEMBERS, { params: { workspaceId } })).status(200).json<any[]>().map((m) => m.user_id);
      for (const id of [ctx.P.OWNER.userId, guest.userId, other.userId]) if (!ids.includes(id)) fail(`the owner lists ${id}`, ids);
    });

    await ctx.step("the guest's member list → 200 with their own row only: no other member is listed", async () => {
      const rows = await eventually(
        async () => (await ctx.client.as(guest).get(MEMBERS, { params: { workspaceId } })).status(200).json<any[]>(),
        (list) => list.every((m) => m.user_id === guest.userId),
        "the guest's own row only",
      );
      if (rows.length !== 1 || rows[0]?.role !== 'guest') fail('one row, role guest', rows);
    });
  },
);

flow(
  'IAM-62',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`PATCH ${MEMBER}`, `GET ${DETAIL}`, `POST ${GRANTS}`, `POST ${ASSIGNMENTS}`],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    try {
      const guest = await team.addMember('member');
      const member = await team.addMember('member');

      await ctx.step('the manifest declares worker and scout; path_access on; OWNER makes one person a guest → 200', async () => {
        await world.writeManifest(TWO_AGENTS, 'ke2e: two agents for guests');
        await guestsAllowed(ctx, project.id);
        (await setRole(owner, workspaceId, guest.userId!, 'guest')).status(200);
      });

      await ctx.step('OWNER shares scout with everyone in the workspace (project principal) → 201 and worker with the guest → 201', async () => {
        (await owner.post(
          ASSIGNMENTS,
          { principal_type: 'project', principal_id: project.id, role_key: 'agent-user', scope_type: 'project', scope_id: project.id, object_type: 'agent', object_id: 'scout' },
          { params: { workspaceId: team.id } },
        )).status(201);
        await world.grantRun('worker', guest);
      });

      await ctx.step('the member runs scout (everyone) and not worker; the guest runs worker only: everyone never reaches a guest', async () => {
        const memberAgents = await eventually(() => runnableAgents(ctx.client.as(member), workspaceId), (a) => a.includes('scout'), 'scout for the member');
        if (memberAgents.includes('worker')) fail('the member does not run worker', memberAgents);
        const guestAgents = await eventually(() => runnableAgents(ctx.client.as(guest), workspaceId), (a) => a.includes('worker'), 'worker for the guest');
        if (JSON.stringify(guestAgents) !== JSON.stringify(['worker'])) fail('the guest runs worker only', guestAgents);
      });

      await ctx.step('OWNER makes the guest a member again → 200: scout (everyone) reaches them too', async () => {
        (await setRole(owner, workspaceId, guest.userId!, 'member')).status(200);
        const agents = await eventually(() => runnableAgents(ctx.client.as(guest), workspaceId), (a) => a.includes('scout'), 'scout after the change');
        if (JSON.stringify(agents) !== JSON.stringify(['scout', 'worker'])) fail('the member runs both', agents);
      });
    } finally {
      await world.close();
    }
  },
);

flow(
  'IAM-63',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`PATCH ${MEMBER}`, `GET ${SESSIONS}`, `GET ${SESSION}`],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    try {
      const guest = await team.addMember('member');
      const member = await team.addMember('member');
      const listed = async (as: Principal) =>
        (await ctx.client.as(as).get(SESSIONS, { params: { workspaceId } })).status(200).json<Array<{ session_id: string }>>().map((row) => row.session_id);
      let shared = '';
      let own = '';

      await ctx.step("path_access on; OWNER makes one person a guest → 200; a session OWNER shares with everyone (visibility project) and the guest's own private session exist", async () => {
        await guestsAllowed(ctx, project.id);
        (await setRole(owner, workspaceId, guest.userId!, 'guest')).status(200);
        shared = await insertSession(world, world.ownerUserId, 'project');
        own = await insertSession(world, guest.userId!, 'private');
      });

      await ctx.step('the member reads the shared session (200) and lists it', async () => {
        (await ctx.client.as(member).get(SESSION, { params: { workspaceId, sessionId: shared } })).status(200);
        if (!(await listed(member)).includes(shared)) fail('the member lists the shared session', await listed(member));
      });

      await ctx.step('the guest reads the shared session → 404 and does not list it; the guest reads and lists their own session', async () => {
        await eventually(
          async () => (await ctx.client.as(guest).get(SESSION, { params: { workspaceId, sessionId: shared } })).statusCode,
          (status) => status === 404,
          'the shared session closed to the guest',
        );
        const sessions = await listed(guest);
        if (sessions.includes(shared)) fail('the guest does not list the shared session', sessions);
        (await ctx.client.as(guest).get(SESSION, { params: { workspaceId, sessionId: own } })).status(200);
        if (!sessions.includes(own)) fail('the guest lists their own session', sessions);
      });
    } finally {
      await world.close();
    }
  },
);

flow(
  'IAM-64',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`PATCH ${MEMBER}`, `POST ${CONNECTORS}`, `GET ${CONNECTORS}`, `POST ${APPS}`],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    const guest = await team.addMember('member');
    const asGuest = ctx.client.as(guest);

    await ctx.step('path_access on; OWNER makes one person a guest → 200', async () => {
      await guestsAllowed(ctx, project.id);
      (await setRole(owner, workspaceId, guest.userId!, 'guest')).status(200);
    });

    await ctx.step('the guest creates no connector → 403; nothing is added', async () => {
      const slug = `ke2e-guest-${Date.now().toString(36)}`;
      await eventually(
        async () => (await asGuest.post(CONNECTORS, { slug, name: 'Guest connector', provider: 'mcp', url: 'https://ke2e.kortix.test/mcp', auth: { type: 'none' } }, { params: { workspaceId } })).statusCode,
        (status) => status === 403,
        'the guest connector refusal',
      );
      const slugs = (await owner.get(CONNECTORS, { params: { workspaceId } })).status(200).json<any>().connectors?.map((c: any) => c.slug) ?? [];
      if (slugs.includes(slug)) fail('no guest connector', slugs);
    });

    await ctx.step('the guest creates no App → 403', async () => {
      (await asGuest.post(APPS, { slug: `ke2e-guest-${Date.now().toString(36)}`, name: 'Guest App' }, { params: { workspaceId } })).status(403);
    });
  },
);

flow(
  'IAM-65',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 300_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${VERSIONS}`, `POST ${CHANGES}`, `POST ${CONNECTORS}`, `GET ${CONNECTORS}`, `PATCH ${MEMBER}`, 'GET /v1/drives', `GET ${ACCESS}`],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);
    const guest = await team.addMember('member');
    const head = async () => (await owner.get(VERSIONS, { params: { workspaceId }, query: { limit: 1 } })).status(200).json<{ head: string }>().head;
    const connector = (slug: string, name: string) => ({ slug, name, provider: 'mcp', url: 'https://ke2e.kortix.test/mcp', auth: { type: 'none' } });
    const slug = `ke2e-made-${Date.now().toString(36)}`;
    try {
      await ctx.step('the split config is committed and imported; config_volume on; path_access off → 200 each', async () => {
        await world.commitToMain(SPLIT, 'ke2e: a split config for create permissions');
        (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        await setFeatureAsOperator(ctx, project.id, 'path_access', false);
      });

      await ctx.step('path_access off: the member adds a connector → 403 and saves a new agent file → 403: creating stays a manager action', async () => {
        (await asMember.post(CONNECTORS, connector(slug, 'Made by a member'), { params: { workspaceId } })).status(403);
        const base = await head();
        (await asMember.post(CHANGES, { base, message: 'ke2e: a new agent, flag off', files: [{ path: 'agents/helper.yaml', content: newAgent('helper') }], removes: [] }, { params: { workspaceId } })).status([202, 403]);
        if ((await head()) !== base) fail('the head stays with the flag off', await head());
      });

      await ctx.step('the operator turns path_access on → 200', async () => {
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
      });

      await ctx.step('path_access on: the member saves agents/helper.yaml → 200, a new version (project.agent.create, AD89)', async () => {
        const base = await head();
        const r = await asMember.post(CHANGES, { base, message: 'ke2e: a new agent by a member', files: [{ path: 'agents/helper.yaml', content: newAgent('helper') }], removes: [] }, { params: { workspaceId } });
        r.status(200);
        if ((await head()) === base) fail('the head moved', base);
      });

      await ctx.step('the member manages /Config/agents/helper.yaml and only reads /Config/agents: the creator manages the new file, never its folder', async () => {
        const driveId = (await owner.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
        const level = async (path: string) => (await asMember.get(ACCESS, { params: { driveId }, query: { path } })).status(200).json<{ access: string }>().access;
        const file = await eventually(() => level('/Config/agents/helper.yaml'), (l) => l === 'manage', 'manage on the new file');
        const folder = await level('/Config/agents');
        if (file !== 'manage' || folder !== 'read') fail('manage on the file, read on the folder', { file, folder });
      });

      await ctx.step('path_access on: a guest (PATCH role guest → 200) saves agents/visitor.yaml → 403 and adds a connector → 403: a guest creates nothing', async () => {
        (await setRole(owner, workspaceId, guest.userId!, 'guest')).status(200);
        const base = await head();
        await eventually(
          async () => (await ctx.client.as(guest).post(CHANGES, { base, message: 'ke2e: by a guest', files: [{ path: 'agents/visitor.yaml', content: newAgent('visitor') }], removes: [] }, { params: { workspaceId } })).statusCode,
          (status) => status === 403,
          'the guest save refused',
        );
        (await ctx.client.as(guest).post(CONNECTORS, connector(`${slug}-g`, 'Made by a guest'), { params: { workspaceId } })).status(403);
        if ((await head()) !== base) fail('the head stays', await head());
      });

      await ctx.step('path_access on: the member adds a connector → 200 (create-only); a second add of the same slug → 409: a creator never replaces one', async () => {
        (await asMember.post(CONNECTORS, connector(slug, 'Made by a member'), { params: { workspaceId } })).status(200).body().has('$.ok', true);
        (await asMember.post(CONNECTORS, connector(slug, 'Replaced by a member'), { params: { workspaceId } })).status(409);
        const names = (await owner.get(CONNECTORS, { params: { workspaceId } })).status(200).json<any>().connectors?.filter((c: any) => c.slug === slug).map((c: any) => c.name);
        if (JSON.stringify(names) !== JSON.stringify(['Made by a member'])) fail('one connector, the first name', names);
      });
      const save = async (path: string, content: string, message: string) =>
        asMember.post(CHANGES, { base: await head(), message, files: [{ path, content }], removes: [] }, { params: { workspaceId } });

      await ctx.step('path_access on: the member saves a new agent declaring secrets all, connectors all, apps all or a permission they lack → 202 held each; the head stays (AD89: lines within their own reach)', async () => {
        const base = await head();
        for (const [file, line] of [
          ['agents/greedy-secrets.yaml', 'secrets: all'],
          ['agents/greedy-connectors.yaml', 'connectors: all'],
          ['agents/greedy-apps.yaml', 'apps: all'],
          ['agents/greedy-perms.yaml', 'kortix_permissions: [project.read, project.agent.write]'],
        ] as const) {
          const name = file.slice('agents/'.length, -'.yaml'.length);
          const content = line.startsWith('kortix_permissions')
            ? newAgent(name).replace('    kortix_permissions: [project.read]\n', `    ${line}\n`)
            : newAgent(name, [line]);
          (await save(file, content, `ke2e: ${line}`)).status(202);
        }
        if ((await head()) !== base) fail('no greedy agent saved', await head());
      });

      await ctx.step('the member edits their own agents/helper.yaml: a new description → 200; secrets all → 202 held: the manage the creation gave holds no line beyond their reach', async () => {
        (await save('agents/helper.yaml', newAgent('helper', [], 'Made by a member, edited.'), 'ke2e: describe helper')).status(200);
        const base = await head();
        const held = (await save('agents/helper.yaml', newAgent('helper', ['secrets: all'], 'Made by a member, edited.'), 'ke2e: helper takes every secret')).status(202).json<{ reason?: { text?: string } }>();
        if (!held.reason?.text?.includes('It gives agent "helper" every secret')) fail('the reason names the line beyond reach', held.reason);
        if ((await head()) !== base) fail('the escalating edit is held', await head());
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);

flow(
  'IAM-66',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`PATCH ${MEMBER}`, `POST ${GRANTS}`, `GET ${GRANTS}`, `POST ${ASSIGNMENTS}`, `GET ${DETAIL}`],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    try {
      const guest = await team.addMember('member');
      const member = await team.addMember('member');
      const share = (principal: Principal) =>
        owner.post(GRANTS, { resource_type: 'agent', resource_id: 'scout', principal_type: 'member', principal_id: principal.userId }, { params: { workspaceId } });

      await ctx.step('the manifest declares worker and scout (no role of their own: the top of the ladder); path_access on; OWNER makes one person a guest → 200', async () => {
        await world.writeManifest(TWO_AGENTS, 'ke2e: two agents for the share warning');
        await guestsAllowed(ctx, project.id);
        (await setRole(owner, workspaceId, guest.userId!, 'guest')).status(200);
      });

      await ctx.step('OWNER shares scout with the guest → 201 with warning {code: agent_role_above_person, agent_role: owner, person_role: guest}', async () => {
        const r = (await share(guest)).status(201);
        r.body().has('$.warning.code', 'agent_role_above_person').has('$.warning.agent_role', 'owner').has('$.warning.person_role', 'guest').has('$.warning.agent', 'scout');
      });

      await ctx.step('OWNER shares scout with a member → 201 with warning person_role member: a warning, never a block', async () => {
        (await share(member)).status(201).body().has('$.warning.person_role', 'member');
      });

      await ctx.step('the same share as an IAM assignment (POST iam/assignments, object agent) → 201 with the warning', async () => {
        (await owner.post(
          ASSIGNMENTS,
          { principal_type: 'user', principal_id: guest.userId, role_key: 'agent-user', scope_type: 'project', scope_id: project.id, object_type: 'agent', object_id: 'worker' },
          { params: { workspaceId: team.id } },
        )).status(201).body().has('$.warning.code', 'agent_role_above_person');
      });

      await ctx.step('OWNER shares scout with themselves (owner, the same rung) → 201 with no warning', async () => {
        const body = (await owner.post(GRANTS, { resource_type: 'agent', resource_id: 'scout', principal_type: 'member', principal_id: ctx.P.OWNER.userId }, { params: { workspaceId } })).status([200, 201]).json<any>();
        if (body.warning !== undefined) fail('no warning for an owner', body);
      });

      await ctx.step('the shares stand: the guest runs scout and worker; the resource grants list both people on scout', async () => {
        const agents = await eventually(() => runnableAgents(ctx.client.as(guest), workspaceId), (a) => a.length === 2, 'both agents for the guest');
        if (JSON.stringify(agents) !== JSON.stringify(['scout', 'worker'])) fail('the guest runs both shared agents', agents);
        const grants = (await owner.get(GRANTS, { params: { workspaceId } })).status(200).json<any>();
        const rows = (grants.grants ?? grants) as Array<{ resource_id: string; principal_id: string }>;
        for (const p of [guest, member]) if (!rows.some((g) => g.resource_id === 'scout' && g.principal_id === p.userId)) fail(`scout is shared with ${p.userId}`, rows);
      });
    } finally {
      await world.close();
    }
  },
);

flow(
  'APP-30',
  {
    domain: 'apps',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [`POST ${APPS}`, `GET ${APP_ACCESS}`, `PATCH ${APP_ACCESS}`, `DELETE ${APP}`],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    let appId = '';
    try {
      const member = await team.addMember('member');
      await ctx.step('the manifest declares worker and scout; OWNER creates an App → 201 (private)', async () => {
        await world.writeManifest(TWO_AGENTS, 'ke2e: two agents for an App');
        const slug = ctx.fixtures.name('agent-share').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 63);
        const r = (await owner.post(APPS, { slug, name: 'ke2e App shared with an agent' }, { params: { workspaceId } })).status(201);
        appId = r.json<any>().app_id;
      });
      const params = () => ({ workspaceId, appId });
      const scout = await world.serviceAccountId('scout');

      await ctx.step('OWNER restricts it to the agent scout alone (agent_ids) → 200; the read-back lists scout in agent_ids', async () => {
        (await owner.patch(APP_ACCESS, { mode: 'restricted', agent_ids: [scout] }, { params: params() })).status(200).body().has('$.mode', 'restricted');
        const access = (await owner.get(APP_ACCESS, { params: params() })).status(200).json<any>();
        if (JSON.stringify(access.agent_ids) !== JSON.stringify([scout])) fail('agent_ids is [scout]', access);
      });

      await ctx.step('a save that names a member and no agent_ids keeps scout; agent_ids [] removes it', async () => {
        (await owner.patch(APP_ACCESS, { mode: 'restricted', member_ids: [member.userId] }, { params: params() })).status(200);
        const kept = (await owner.get(APP_ACCESS, { params: params() })).status(200).json<any>();
        if (JSON.stringify(kept.agent_ids) !== JSON.stringify([scout]) || !kept.member_ids.includes(member.userId)) fail('scout kept beside the member', kept);
        (await owner.patch(APP_ACCESS, { mode: 'restricted', member_ids: [member.userId], agent_ids: [] }, { params: params() })).status(200);
        const cleared = (await owner.get(APP_ACCESS, { params: params() })).status(200).json<any>();
        if (cleared.agent_ids.length !== 0) fail('no agent left', cleared);
      });

      await ctx.step("an agent id that is not an agent of this workspace → 404 'agent not found in this account' (as an unknown member or group); restricted with nobody → 400; the policy is unchanged", async () => {
        (await owner.patch(APP_ACCESS, { mode: 'restricted', agent_ids: ['00000000-0000-4000-8000-000000000000'] }, { params: params() })).status(404).body().has('$.error', 'agent not found in this account');
        (await owner.patch(APP_ACCESS, { mode: 'restricted', member_ids: [], group_ids: [], agent_ids: [] }, { params: params() })).status(400);
        const access = (await owner.get(APP_ACCESS, { params: params() })).status(200).json<any>();
        if (access.agent_ids.length !== 0 || !access.member_ids.includes(member.userId)) fail('the member-only policy stays', access);
      });

      await ctx.step('a member edits no allow-list → 403', async () => {
        (await ctx.client.as(member).patch(APP_ACCESS, { mode: 'restricted', agent_ids: [scout] }, { params: params() })).status(403);
      });
    } finally {
      if (appId) await owner.del(APP, { params: { workspaceId, appId } }).catch(() => undefined);
      await world.close();
    }
  },
);

flow(
  'APP-31',
  {
    domain: 'apps',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`PATCH ${MEMBER}`, `POST ${APPS}`, `GET ${APPS}`, `GET ${APP}`, `PATCH ${APP_ACCESS}`, `DELETE ${APP}`],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const owner = ctx.client.as(ctx.P.OWNER);
    const workspaceId = project.id;
    const guest = await team.addMember('member');
    const member = await team.addMember('member');
    let appId = '';
    const listed = async (as: Principal) => ((await ctx.client.as(as).get(APPS, { params: { workspaceId } })).status(200).json<any>().apps ?? []).map((a: any) => a.app_id) as string[];
    try {
      await ctx.step('path_access on; OWNER makes one person a guest → 200 and shares an App with everyone in the workspace (mode project) → 200', async () => {
        await guestsAllowed(ctx, project.id);
        (await setRole(owner, workspaceId, guest.userId!, 'guest')).status(200);
        const slug = ctx.fixtures.name('guest-app').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 63);
        appId = (await owner.post(APPS, { slug, name: 'ke2e App for everyone' }, { params: { workspaceId } })).status(201).json<any>().app_id;
        (await owner.patch(APP_ACCESS, { mode: 'project' }, { params: { workspaceId, appId } })).status(200).body().has('$.mode', 'project');
      });

      await ctx.step('the member lists and reads it (200); the guest does not list it and reads 404: everyone never reaches a guest', async () => {
        if (!(await listed(member)).includes(appId)) fail('the member lists the App', await listed(member));
        (await ctx.client.as(member).get(APP, { params: { workspaceId, appId } })).status(200);
        await eventually(async () => (await ctx.client.as(guest).get(APP, { params: { workspaceId, appId } })).statusCode, (s) => s === 404, 'the App closed to the guest');
        if ((await listed(guest)).includes(appId)) fail('the guest does not list the App', await listed(guest));
      });

      await ctx.step('OWNER restricts it to the guest by name → 200: the guest lists and reads it (200)', async () => {
        (await owner.patch(APP_ACCESS, { mode: 'restricted', member_ids: [guest.userId] }, { params: { workspaceId, appId } })).status(200);
        (await ctx.client.as(guest).get(APP, { params: { workspaceId, appId } })).status(200);
        if (!(await listed(guest)).includes(appId)) fail('the guest lists the App shared with them', await listed(guest));
      });
    } finally {
      if (appId) await owner.del(APP, { params: { workspaceId, appId } }).catch(() => undefined);
    }
  },
);
