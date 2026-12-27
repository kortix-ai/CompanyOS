import { describe, expect, test } from 'bun:test';
import { createEnv, envRefusal, isPlainChat, envPatch, gatewayModel, instructionsOf, projectEnv, sessionAgent, sharedAgent, toolsOff } from './agent-spec';

const GATEWAY = 'https://gateway.example/v1/llm/';
const compiled = (agent: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ default_agent: 'worker', agent: { worker: agent }, ...extra });

describe('tools a Managed PI agent has off', () => {
  test('no rules, or a plain allow: none', () => {
    expect(toolsOff({})).toEqual([]);
    expect(toolsOff({ permission: 'allow' })).toEqual([]);
    expect(toolsOff({ permission: { '*': 'allow', skill: { '*': 'deny' } } })).toEqual([]);
  });

  test('deny and ask turn a tool off, by its capability too', () => {
    expect(toolsOff({ permission: { bash: 'deny' } })).toEqual(['bash']);
    expect(toolsOff({ permission: { edit: 'ask' } })).toEqual(['write', 'edit']);
    expect(toolsOff({ permission: { webfetch: 'deny' } })).toEqual(['web_fetch']);
    expect(toolsOff({ permission: 'ask' })).toHaveLength(8);
  });

  test('a pattern Platinum cannot enforce turns the whole tool off', () => {
    expect(toolsOff({ permission: { bash: { '*': 'allow', 'rm -rf *': 'deny' } } })).toEqual(['bash']);
    expect(toolsOff({ permission: { bash: { 'git *': 'allow' }, '*': 'deny' } })).toHaveLength(8);
  });

  test("the tool's own rule outranks the catch-all, whatever the order", () => {
    expect(toolsOff({ permission: { bash: 'allow', '*': 'deny' } })).not.toContain('bash');
    expect(toolsOff({ permission: { '*': 'allow', bash: 'deny' } })).toEqual(['bash']);
  });

  test('the catch-all covers paths outside the workspace', () => {
    expect(toolsOff({ permission: { '*': 'deny', read: 'allow' } })).toContain('read');
    expect(toolsOff({ permission: { '*': 'deny', read: 'allow', external_directory: 'allow' } })).not.toContain('read');
  });

  test("the daemon's web tool off turns web_fetch off; on, it grants nothing", () => {
    expect(toolsOff({ tools: { scrape_webpage: false } })).toEqual(['web_fetch']);
    expect(toolsOff({ permission: { scrape_webpage: 'deny' } })).toEqual(['web_fetch']);
    expect(toolsOff({ tools: { '*': false, scrape_webpage: true } })).toContain('web_fetch');
  });

  test('a rule on paths outside the workspace turns off the tools it covers', () => {
    expect(toolsOff({ permission: { external_directory: 'deny' } })).toEqual(['read', 'write', 'edit', 'ls', 'grep', 'glob']);
  });

  test('the tools grant: a list is all there is, an exclusion only removes', () => {
    expect(toolsOff({ tools: { '*': false, read: true, webfetch: true } })).toEqual(['bash', 'write', 'edit', 'ls', 'grep', 'glob']);
    expect(toolsOff({ tools: { bash: false } })).toEqual(['bash']);
    expect(toolsOff({ tools: { '*': false } })).toHaveLength(8);
  });
});

describe('the agent a session runs', () => {
  test('the named one, or the default', () => {
    expect(sessionAgent(compiled({ prompt: 'Hi' }), 'worker')?.prompt).toBe('Hi');
    expect(sessionAgent(compiled({ prompt: 'Hi' }), 'default')?.prompt).toBe('Hi');
    expect(sessionAgent(null, 'worker')).toBeNull();
  });

  test('refused: one that is unknown, off, or a program', () => {
    expect(() => sessionAgent(compiled({}), 'other')).toThrow('has no agent');
    expect(() => sessionAgent(compiled({ disable: true }), 'worker')).toThrow('is off');
    expect(() => sessionAgent(compiled({ run: './go.sh' }), 'worker')).toThrow('program agent');
  });

  test('its prompt, then the tools it lacks', () => {
    expect(instructionsOf(null)).toBeNull();
    expect(instructionsOf({ prompt: ' Be kind. ' })).toBe('Be kind.');
    expect(instructionsOf({ prompt: 'Be kind.', permission: { bash: 'deny' } })).toBe('Be kind.\n\nThese tools are off for you: bash. Say so when a task needs one.');
  });

  test('sessions with the same tools share one agent; other tools are another agent', () => {
    const model = gatewayModel('kortix/some-model', GATEWAY);
    expect(sharedAgent([], model).name).toBe(sharedAgent([], model).name);
    expect(sharedAgent(['write', 'bash'], model).name).toBe(sharedAgent(['bash', 'write'], model).name);
    expect(sharedAgent(['bash'], model).name).not.toBe(sharedAgent([], model).name);
    expect(sharedAgent(['bash'], model).tools).toEqual([{ type: 'agent_toolset', configs: [{ name: 'bash', enabled: false }] }]);
  });
});

test('only a plain chat of a workspace agent runs here', () => {
  const plain = { platformMetaAgent: false, body: {} };
  expect(isPlainChat(plain)).toBe(true);
  expect(isPlainChat({ ...plain, source: 'trigger:daily', body: { runtime_context: { ticket: '1' } } })).toBe(true);
  for (const other of [
    { platformMetaAgent: true }, { callerSessionId: 's' }, { spaceId: 'x' }, { botChatId: 'b' }, { source: 'system:space-watcher' },
    { body: { parent_session_id: 's' } }, { body: { fork_from_session_id: 's' } }, { body: { runtime_context: { 'kortix.agent.instructions': 'x' } } },
  ]) expect(isPlainChat({ ...plain, ...other })).toBe(false);
});

test('a gateway model: its wire id, the gateway, the effort; a subscription model is refused', () => {
  expect(gatewayModel('kortix/vendor/m-1', GATEWAY, 'max')).toEqual({ provider: 'kortix', id: 'vendor/m-1', api: 'openai-completions', base_url: 'https://gateway.example/v1/llm', thinking: 'high' });
  expect(gatewayModel('m-1', GATEWAY).thinking).toBeUndefined();
  expect(() => gatewayModel('claude-agent/x', GATEWAY)).toThrow('does not run on Managed PI');
});

describe('variables', () => {
  test('a session gets its identity and the project secrets, never a Kortix credential', () => {
    const { env, refused } = createEnv({
      KORTIX_TOKEN: 'secret-token', KORTIX_LLM_BASE_URL: GATEWAY, KORTIX_COMPILED_AGENT_CONFIG: '{}', KORTIX_PROJECT_ID: 'p1', KORTIX_SESSION_ID: 's1',
      KORTIX_PROJECT_SECRET_NAMES: 'STRIPE_KEY,HOME,KORTIX_TOKEN,MISSING', STRIPE_KEY: 'sk', HOME: '/x', SLACK_THREAD_TS: '1',
    });
    expect(env).toEqual({ STRIPE_KEY: 'sk', KORTIX_PROJECT_ID: 'p1', KORTIX_SESSION_ID: 's1' });
    expect(refused).toEqual(['HOME', 'KORTIX_TOKEN']);
  });

  test('what Platinum would refuse is left out and named', () => {
    expect(projectEnv({ OK: '1', '1BAD': 'x', LD_PRELOAD: 'x', BIG: 'x'.repeat(32 * 1024 + 1) })).toEqual({ env: { OK: '1' }, refused: ['1BAD', 'LD_PRELOAD', 'BIG'] });
  });

  test('the limits on all variables together', () => {
    expect(envRefusal({ A: '1' })).toBeNull();
    expect(envRefusal(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`V${i}`, 'x'.repeat(30_000)])))).toContain('128 KiB');
  });

  test('a push removes a secret taken away, and keeps the identity', () => {
    expect(envPatch(['KORTIX_PROJECT_ID', 'OLD', 'KEEP'], { KEEP: '2', NEW: '3' })).toEqual({ KEEP: '2', NEW: '3', OLD: null });
  });
});
