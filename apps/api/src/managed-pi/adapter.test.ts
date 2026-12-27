/** The provider and the adapter routes against a fake Platinum: what each call sends. */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { config } from '../config';

const KEY = 'service-key';
let stored: { agentName: string; metadata: Record<string, unknown> } = { agentName: 'worker', metadata: {} };
let row: { config: { serviceKey: string }; metadata: unknown } = { config: { serviceKey: KEY }, metadata: {} };
mock.module('../shared/db', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [row] }), innerJoin: () => ({ where: () => ({ limit: async () => [stored] }) }) }),
    }),
  },
}));

const { ManagedPiProvider } = await import('../platform/providers/managed-pi/provider');
const { managedPiRuntimeApp, registerManagedPiRoutes } = await import('./routes');
registerManagedPiRoutes();

type Call = { method: string; path: string; body: any };
let calls: Call[] = [];
let agents: Array<{ id: string; name: string; version: number; tools: unknown; system?: string }> = [];
let session: Record<string, any> = {};
let refuse: (c: Call) => Response | null = () => null;
const saved = { url: config.MANAGED_PI_API_URL, key: config.MANAGED_PI_API_KEY, model: config.MANAGED_PI_MODEL };

const platinum = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const text = await req.text();
    const c = { method: req.method, path: url.pathname, body: text ? JSON.parse(text) : null };
    calls.push(c);
    const no = refuse(c);
    if (no) return no;
    if (c.path === '/v1/secrets') return Response.json(c.method === 'POST' ? { id: 'sec_1' } : { items: [], cursor: null });
    if (c.path === '/v1/agents' && c.method === 'GET') return Response.json({ data: agents, has_more: false });
    if (c.path === '/v1/agents') {
      const agent = { id: `agt_${agents.length + 1}`, version: 1, name: c.body.name, tools: c.body.tools, system: c.body.system };
      agents.push(agent);
      return Response.json(agent, { status: 201 });
    }
    if (c.path.startsWith('/v1/agents/')) return Response.json(agents.find((a) => a.id === c.path.split('/')[3]) ?? { tools: [] });
    if (c.path === '/v1/sessions') return Response.json({ id: 'ses_1', agent: { id: c.body.agent.id, version: 1 } }, { status: 201 });
    if (c.path.endsWith('/events')) return Response.json({ data: [{ seq: 7 }] });
    return Response.json(session);
  },
});
beforeAll(() => Object.assign(config, { MANAGED_PI_API_URL: `http://127.0.0.1:${platinum.port}`, MANAGED_PI_API_KEY: 'k', MANAGED_PI_MODEL: '' }));
afterAll(() => {
  Object.assign(config, { MANAGED_PI_API_URL: saved.url, MANAGED_PI_API_KEY: saved.key, MANAGED_PI_MODEL: saved.model });
  platinum.stop(true);
});
beforeEach(() => {
  calls = [];
  refuse = () => null;
  row = { config: { serviceKey: KEY }, metadata: {} };
  stored = { agentName: 'worker', metadata: {} };
  session = live;
});

const live = {
  agent: { id: 'agt_1', version: 1 }, status: 'idle', metadata: { kortix_agent: 'worker', kortix_shared_agent: '1' }, env_names: ['API_KEY', 'KORTIX_PROJECT_ID', 'REVOKED'],
  overrides: { model: { id: 'm-1', base_url: 'https://gateway.example/v1/llm' } },
};
const sent = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);
const create = (over: Record<string, string> = {}, agent: Record<string, unknown> = { prompt: 'Be kind.' }) =>
  new ManagedPiProvider().create({
    accountId: 'a', userId: 'u', name: 'Chat', sandboxId: 'box-1',
    envVars: {
      KORTIX_TOKEN: 'kortix-token', KORTIX_LLM_BASE_URL: 'https://gateway.example/v1/llm', KORTIX_AGENT_NAME: 'worker', KORTIX_MODEL: 'kortix/m-1',
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify({ agent: { worker: agent } }), KORTIX_PROJECT_SECRET_NAMES: 'API_KEY', API_KEY: 'v', ...over,
    },
  });
const post = (path: string, body: unknown) =>
  managedPiRuntimeApp.request(`/ses_1/kortix/${path}`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('create', () => {
  test('two sessions share one agent; prompt, model, key and variables are the session\'s own', async () => {
    const first = await create();
    await create({ KORTIX_MODEL: 'm-2' });
    expect(sent('POST', '/v1/agents')).toHaveLength(1);
    const [a, b] = sent('POST', '/v1/sessions').map((c) => c.body);
    expect(a).toMatchObject({ instructions: 'Be kind.', model: { id: 'm-1' }, model_secret: 'kortix-box-1-gateway', env: { API_KEY: 'v', KORTIX_AGENT_NAME: 'worker' } });
    expect(b.model.id).toBe('m-2');
    expect(b.agent.id).toBe(a.agent.id);
    expect(first.metadata).toEqual({ managedPi: { sharedAgentId: a.agent.id, agentVersion: 1, secretId: 'sec_1' } });
    // The credential is the secret's value and nowhere else.
    expect(JSON.stringify([...sent('POST', '/v1/sessions'), ...sent('POST', '/v1/agents')])).not.toContain('kortix-token');
  });

  test('an agent archived meanwhile is replaced', async () => {
    await create();
    agents = [];
    let refused = false;
    refuse = (c) => {
      if (refused || c.path !== '/v1/sessions') return null;
      refused = true;
      return Response.json({ code: 'agent_archived', error: 'archived' }, { status: 409 });
    };
    await create();
    expect(sent('POST', '/v1/agents')).toHaveLength(1);
    expect(sent('POST', '/v1/sessions')).toHaveLength(3);
  });

  test('an agent that cannot run here is refused before anything is made', async () => {
    await expect(create({}, { run: './go.sh' })).rejects.toThrow('program agent');
    expect(calls).toEqual([]);
  });

  test('a session with limits of its own, or too many variables, is refused before anything is made', async () => {
    await expect(create({ KORTIX_SESSION_CONTEXT: '{"kortix.subagent.tools":"read"}' })).rejects.toThrow('limits of its own');
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`V${i}`, 'x']));
    await expect(create({ ...many, KORTIX_PROJECT_SECRET_NAMES: Object.keys(many).join() })).rejects.toThrow('takes 100');
    expect(calls).toEqual([]);
  });

  test('a shared agent somebody edited is not used', async () => {
    refuse = (c) => (c.path === '/v1/sessions' && c.body.agent.id === 'agt_1' ? Response.json({ code: 'agent_archived', error: 'x' }, { status: 409 }) : null);
    await create().catch(() => {});
    agents = agents.map((a) => ({ ...a, tools: [{ type: 'agent_toolset', configs: [{ name: 'read', enabled: false }] }] }));
    calls = [];
    refuse = () => null;
    await create({}, { permission: { bash: 'deny' } });
    expect(sent('POST', '/v1/agents')).toHaveLength(1);
  });

  test('a failed session create removes its secret', async () => {
    refuse = (c) => (c.path === '/v1/sessions' ? Response.json({ code: 'invalid_request', error: 'no' }, { status: 400 }) : null);
    await expect(create()).rejects.toThrow('invalid_request');
    expect(sent('DELETE', '/v1/secrets/sec_1')).toHaveLength(1);
  });
});

test('a restart is a fresh process; a stop keeps the memory', async () => {
  await new ManagedPiProvider().stop('ses_1', { discardMemory: true });
  await new ManagedPiProvider().stop('ses_1');
  expect(calls.map((c) => c.path)).toEqual(['/v1/sessions/ses_1/restart', '/v1/sessions/ses_1/stop', '/v1/sessions/ses_1/stop']);
  calls = [];
  refuse = (c) => (c.path.endsWith('/restart') ? Response.json({ code: 'session_provisioning', error: 'x' }, { status: 409 }) : null);
  await new ManagedPiProvider().stop('ses_1', { discardMemory: true });
  expect(calls.at(-1)!.path).toBe('/v1/sessions/ses_1/stop');
});

describe('remove', () => {
  const remove = () => new ManagedPiProvider().remove('ses_1');
  const archives = () => calls.filter((c) => c.path.endsWith('/archive'));

  test('a shared agent is never archived, by the row or by the session', async () => {
    session = { agent: { id: 'agt_1' }, metadata: { kortix_shared_agent: '1', kortix_agent_secret: 'sec_1' } };
    await remove();
    row = { ...row, metadata: { managedPi: { sharedAgentId: 'agt_1', secretId: 'sec_1' } } };
    session = { agent: { id: 'agt_1' } };
    await remove();
    expect(archives()).toEqual([]);
    expect(sent('DELETE', '/v1/secrets/sec_1')).toHaveLength(2);
  });

  test("an older session's own agent still goes with it", async () => {
    row = { ...row, metadata: { managedPi: { agentId: 'agt_own', secretId: 'sec_1' } } };
    await remove();
    expect(archives().map((c) => c.path)).toEqual(['/v1/agents/agt_own/archive']);
  });
});

describe('adapter', () => {
  test('a prompt carries its Kortix id as the client_id', async () => {
    const res = await post('runtime/sessions/ses_1/prompt', { message_id: 'msg_abc', parts: [{ type: 'text', text: 'hi' }] });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ message_id: 'msg_abc' });
    expect(sent('POST', '/v1/sessions/ses_1/events')[0]!.body.events[0]).toMatchObject({ client_id: 'msg_abc' });
  });

  const prompt = (over: Record<string, unknown> = {}) => post('runtime/sessions/ses_1/prompt', { message_id: 'msg_p', parts: [{ type: 'text', text: 'hi' }], ...over });
  const push = (over: Record<string, unknown> = {}) => post('env', { env: { API_KEY: 'v2' }, names: ['API_KEY'], revision: 'r1', ...over });
  const patches = () => sent('POST', '/v1/sessions/ses_1').map((c) => c.body);

  test('an env push sets the variables, removes a revoked one, and answers the proof the caller checks', async () => {
    const res = await push();
    expect(patches()).toEqual([{ env: { REVOKED: null } }, { env: { API_KEY: 'v2' } }]);
    expect(await res.json()).toMatchObject({ ok: true, revision: 'r1', exported: 1, agent_env_written: true, runtime: 'ok' });
  });

  test('a model push while a turn runs still lands the variables, and fails for the model', async () => {
    refuse = (c) => (c.body?.model ? Response.json({ code: 'session_busy', error: 'busy' }, { status: 409 }) : null);
    const res = await push({ runtimeEnv: { KORTIX_MODEL: 'kortix/m-9' } });
    expect(patches()[0]).toHaveProperty('env');
    expect(patches()[2]).toMatchObject({ model: { id: 'm-9' } });
    expect(res.status).toBe(409);
  });

  test('a config push changes the prompt; one that takes a tool away ends the session\'s prompts', async () => {
    agents = [{ id: 'agt_1', name: 'x', version: 1, tools: [{ type: 'agent_toolset' }] }];
    const configPush = (agent: unknown) => push({ runtimeEnv: { KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify({ agent: { worker: agent } }), KORTIX_COMPILED_AGENT_CONFIG_ETAG: 'e2' } });
    expect(await (await configPush({ prompt: 'New.' })).json()).toMatchObject({ runtime_reload: 'disposed' });
    expect(patches()[2]).toEqual({ instructions: 'New.', metadata: { kortix_outdated: null, kortix_config_etag: 'e2' } });
    calls = [];
    const tightened = await configPush({ prompt: 'New.', permission: { bash: 'deny' } });
    expect(tightened.status).toBe(409);
    expect(patches()).toEqual([{ env: { REVOKED: null } }, { env: { API_KEY: 'v2' } }, { metadata: { kortix_outdated: 'tools', kortix_config_etag: 'e2' } }]);
    session = { ...live, metadata: { ...live.metadata, kortix_outdated: 'tools' } };
    expect((await prompt()).status).toBe(409);
    expect(sent('POST', '/v1/sessions/ses_1/events')).toEqual([]);
  });

  test('a config push that adds a tool keeps the session as it is', async () => {
    agents = [{ id: 'agt_1', name: 'x', version: 1, tools: [{ type: 'agent_toolset', configs: [{ name: 'bash', enabled: false }] }] }];
    const res = await push({ runtimeEnv: { KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify({ agent: { worker: { prompt: 'New.' } } }) } });
    expect(await res.json()).toMatchObject({ runtime_reload: 'kept-old' });
    expect(patches().at(-1).instructions).toContain('New.');
    expect(patches().at(-1).instructions).toContain('off for you: bash');
  });

  test("another agent's variables never reach the session, and it takes no prompt as that agent", async () => {
    stored = { agentName: 'other', metadata: {} };
    expect((await push()).status).toBe(409);
    expect((await prompt()).status).toBe(409);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  test('a first-stage session gets no secret, and still answers prompts', async () => {
    session = { ...live, metadata: {}, overrides: {} };
    expect(await (await push()).json()).toMatchObject({ ok: true, exported: 0, agent_env_written: false });
    expect((await push({ runtimeEnv: { KORTIX_MODEL: 'm-9' } })).status).toBe(409);
    expect(patches()).toEqual([]);
    expect((await prompt()).status).toBe(202);
  });

  test('a model picked while the session was busy or stopped lands with the next prompt', async () => {
    stored = { agentName: 'worker', metadata: { model: 'kortix/m-2' } };
    expect((await prompt()).status).toBe(202);
    expect(patches()).toEqual([{ model: { provider: 'kortix', id: 'm-2', api: 'openai-completions', base_url: 'https://gateway.example/v1/llm' } }]);
    calls = [];
    await prompt({ model: { providerID: 'kortix', modelID: 'm-3' } });
    expect(patches()[0].model.id).toBe('m-3');
    calls = [];
    await prompt({ model: 'kortix/m-3', variant: 'high' });
    expect(patches()[0].model).toMatchObject({ id: 'm-3', thinking: 'high' });
    calls = [];
    expect((await prompt({ model: 'claude-agent/opus' })).status).toBe(400);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    calls = [];
    stored = { agentName: 'worker', metadata: { model: 'm-1' } };
    await prompt();
    expect(patches()).toEqual([]);
  });

  test('more variables than Platinum takes: refused by name of the limit, the revocation still lands', async () => {
    const res = await push({ env: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`V${i}`, 'x'])) });
    expect(res.status).toBe(422);
    expect(patches()).toEqual([{ env: { API_KEY: null, REVOKED: null } }]);
  });

  test('a revocation lands even when Platinum refuses the variables sent with it', async () => {
    refuse = (c) => (c.method === 'POST' && c.body?.env?.API_KEY ? Response.json({ code: 'invalid', error: 'too many' }, { status: 400 }) : null);
    expect((await push()).status).toBeGreaterThanOrEqual(400);
    expect(patches()[0]).toEqual({ env: { REVOKED: null } });
  });

  test('health names the config the session runs, which is what makes Kortix push a newer one', async () => {
    session = { ...live, metadata: { ...live.metadata, kortix_config_etag: 'e1' } };
    const res = await managedPiRuntimeApp.request('/ses_1/kortix/health', { headers: { authorization: `Bearer ${KEY}` } });
    const { agent_config_etag, capabilities } = (await res.json()) as { agent_config_etag: string; capabilities: string[] };
    expect(agent_config_etag).toBe('e1');
    expect(capabilities).toContain('agent-config.env-gz.v1');
  });

  test('a prompt while Platinum still builds the session is not ready yet, not failed', async () => {
    refuse = (c) => (c.path.endsWith('/events') ? Response.json({ code: 'session_provisioning', error: 'wait' }, { status: 409 }) : null);
    expect((await prompt()).status).toBe(503);
  });

  test('a Platinum refusal of a revocation is an error, never a success', async () => {
    refuse = (c) => (c.method === 'POST' && c.path === '/v1/sessions/ses_1' ? Response.json({ error: 'down' }, { status: 503 }) : null);
    expect((await push()).status).toBe(502);
  });

  test('without the service key: 401', async () => {
    expect((await managedPiRuntimeApp.request('/ses_1/kortix/env', { method: 'POST', body: '{}' })).status).toBe(401);
  });
});
