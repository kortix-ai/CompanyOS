/**
 * What a Kortix session's agent is on Platinum Managed PI, from the env every
 * session box gets (`session-runtime-env.ts`). No I/O.
 *
 * Platinum fixes an agent's tools and base prompt in the agent; the rest belongs
 * to one session. So sessions with the same tools share one Platinum agent
 * (named by its content), and the session carries the Kortix agent's prompt, its
 * model, its key and its variables.
 */
import { createHash } from 'node:crypto';
import { comparePatterns } from '@kortix/api-contract/permission-rules';
import { toolAllowed, type CompiledAgent, type CompiledAgentSet } from '@kortix/api-contract/runtime-relay';

/**
 * Whether a new session is an ordinary chat of a workspace agent. Every other kind
 * (a child, a fork, a Space's chat or watcher, a Bot, My Kortix) carries limits, tools
 * or instructions of its own that only the Kortix daemon applies: it runs there.
 */
export function isPlainChat(create: {
  platformMetaAgent: boolean;
  callerSessionId?: string | null;
  spaceId?: string | null;
  botChatId?: string | null;
  spaceWatcher?: boolean;
  body: Record<string, unknown>;
}): boolean {
  if (create.platformMetaAgent || create.callerSessionId || create.spaceId || create.botChatId || create.spaceWatcher) return false;
  if (create.body.parent_session_id !== undefined || create.body.fork_from_session_id !== undefined) return false;
  return !hasOwnLimits(create.body.runtime_context);
}

/** A runtime context with a key only the daemon reads (`kortix.…`). */
function hasOwnLimits(context: unknown): boolean {
  return !!context && typeof context === 'object' && Object.keys(context).some((key) => key.startsWith('kortix.'));
}

/** Throws for a session `isPlainChat` should have kept away (`KORTIX_SESSION_CONTEXT`). */
export function assertNoOwnLimits(raw: string | undefined): void {
  if (raw && hasOwnLimits(JSON.parse(raw))) throw new Error('[managed_pi] this session has limits of its own, which need the Kortix daemon');
}

/** Platinum's built-in tools: the names a kortix.yaml `tools` grant may use for each, its permission
 * capability, and the daemon's tool that does the same (off there is off here; on there grants nothing). */
const TOOLS = [
  { name: 'bash', aliases: ['bash'], capability: 'bash' },
  { name: 'read', aliases: ['read'], capability: 'read' },
  { name: 'write', aliases: ['write'], capability: 'edit' },
  { name: 'edit', aliases: ['edit'], capability: 'edit' },
  { name: 'ls', aliases: ['ls', 'list'], capability: 'list' },
  { name: 'grep', aliases: ['grep'], capability: 'grep' },
  { name: 'glob', aliases: ['glob'], capability: 'glob' },
  { name: 'web_fetch', aliases: ['web_fetch', 'webfetch'], capability: 'webfetch', same: 'scrape_webpage' },
] as const satisfies ReadonlyArray<{ name: string; aliases: readonly string[]; capability: string; same?: string }>;
export type ManagedPiTool = (typeof TOOLS)[number]['name'];

/** The tools whose path the `external_directory` permission checks. */
const PATH_TOOLS: readonly string[] = ['read', 'write', 'edit', 'grep', 'glob', 'ls'];

const matches = (name: string, pattern: string) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 's').test(name);

/**
 * True when the rules allow every call of a tool. Platinum enforces a tool whole:
 * on or off. A rule it cannot enforce (`ask`, `deny`, or a pattern that is either)
 * therefore turns the tool off, never on.
 */
function alwaysAllowed(permission: unknown, names: readonly string[]): boolean {
  if (permission === undefined || permission === null) return true;
  if (typeof permission !== 'object') return permission === 'allow';
  const rules = permission as Record<string, unknown>;
  const keys = Object.keys(rules)
    .filter((key) => names.some((name) => matches(name, key)))
    .sort((a, b) => comparePatterns(b, a));
  for (const key of keys) {
    const rule = rules[key];
    if (!rule || typeof rule !== 'object') return rule === 'allow';
    const patterns = rule as Record<string, unknown>;
    if (Object.values(patterns).some((action) => action !== 'allow')) return false;
    if (patterns['*'] === 'allow') return true;
  }
  return true;
}

/** The built-in tools this agent may not use on Managed PI. */
export function toolsOff(agent: Pick<CompiledAgent, 'tools' | 'permission'> | undefined): ManagedPiTool[] {
  if (!agent) return [];
  const { tools, permission } = agent;
  return TOOLS.filter((tool) => {
    const { name, aliases, capability } = tool;
    const named = tools && aliases.find((alias) => Object.hasOwn(tools, alias));
    if (!toolAllowed(tools, named || name)) return true;
    if (!alwaysAllowed(permission, [...aliases, capability])) return true;
    // A path outside the workspace answers to `external_directory` too, `*` included.
    if (PATH_TOOLS.includes(name) && !alwaysAllowed(permission, ['external_directory'])) return true;
    return 'same' in tool && (tools?.[tool.same] === false || !alwaysAllowed(permission, [tool.same]));
  }).map((t) => t.name);
}

export interface ManagedPiModel {
  provider: string;
  id: string;
  api?: 'openai-completions';
  base_url?: string;
  thinking?: 'off' | 'minimal' | 'low' | 'medium' | 'high';
}

const THINKING: Record<string, ManagedPiModel['thinking']> = {
  none: 'off', off: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high',
};

/** A model a Claude subscription runs (`claude-agent/opus`): only the Kortix daemon can. */
export const isClaudeSubscriptionModel = (ref: string | null | undefined): boolean => /^(kortix\/)?claude-agent\//.test(ref?.trim() ?? '');

/** A gateway model (`kortix/<id>` or `<id>`) as Platinum calls it. A Claude subscription model needs the Kortix daemon. */
export function gatewayModel(ref: string, gateway: string, variant?: string): ManagedPiModel {
  const id = ref.trim().replace(/^kortix\//, '');
  if (!id || isClaudeSubscriptionModel(id)) throw new Error(`[managed_pi] the model ${JSON.stringify(ref)} does not run on Managed PI`);
  const thinking = variant ? THINKING[variant.toLowerCase()] : undefined;
  return { provider: 'kortix', id, api: 'openai-completions', base_url: gateway.replace(/\/+$/, ''), ...(thinking ? { thinking } : {}) };
}

/** The agent a session runs, out of the compiled set. Null: the set names none (a workspace with no kortix.yaml). */
export function sessionAgent(compiled: string | null | undefined, agentName: string | undefined): CompiledAgent | null {
  if (!compiled) return null;
  const set = JSON.parse(compiled) as CompiledAgentSet;
  const name = agentName && agentName !== 'default' ? agentName : set.default_agent;
  const agent = name ? set.agent?.[name] : undefined;
  if (!agent) {
    // A named agent the config does not hold must not run with every tool.
    if (name) throw new Error(`[managed_pi] the workspace config has no agent ${JSON.stringify(name)}`);
    return null;
  }
  if (agent.disable) throw new Error(`[managed_pi] the agent ${JSON.stringify(name)} is off`);
  if (agent.run) throw new Error(`[managed_pi] ${JSON.stringify(name)} is a program agent, which needs the Kortix daemon`);
  return agent;
}

/** Every session's base prompt. The Kortix agent's own prompt follows it as the session's `instructions`. */
export const BASE_SYSTEM = [
  'You are a Kortix agent running in a Linux sandbox. Work in /workspace, which keeps its files between turns.',
  'Use your tools to act, in small steps you can check. Report only what you did or saw. Lead with the result, in plain words.',
].join('\n');

/** The Kortix agent's own prompt, and the tools the session lacks. Null: nothing to add. */
export function instructionsOf(agent: CompiledAgent | null, off: readonly string[] = toolsOff(agent ?? undefined)): string | null {
  const parts = [agent?.prompt?.trim(), off.length ? `These tools are off for you: ${off.join(', ')}. Say so when a task needs one.` : ''].filter(Boolean);
  return parts.length ? parts.join('\n\n') : null;
}

/** The tools a Platinum agent has off. */
export function toolsOffIn(tools: unknown): string[] {
  const set = (Array.isArray(tools) ? tools : []).find((t) => t?.type === 'agent_toolset') as { configs?: Array<{ name: string; enabled?: boolean }> } | undefined;
  return (set?.configs ?? []).filter((t) => t.enabled === false).map((t) => t.name).sort();
}

/** The shared Platinum agent's body. Its name is its content: a change is another agent, so no session changes under a running one. */
export function sharedAgent(off: readonly ManagedPiTool[], model: ManagedPiModel) {
  const body = {
    model,
    system: BASE_SYSTEM,
    tools: [{ type: 'agent_toolset', ...(off.length ? { configs: [...off].sort().map((name) => ({ name, enabled: false })) } : {}) }],
  };
  return { name: `kortix-${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16)}`, ...body };
}

// ─── Variables ──────────────────────────────────────────────────────────────

/** The session's own facts, for the commands the agent runs. Never KORTIX_TOKEN: the box holds no Kortix credential. */
const IDENTITY = ['KORTIX_PROJECT_ID', 'KORTIX_SESSION_ID', 'KORTIX_AGENT_NAME', 'KORTIX_API_URL', 'KORTIX_FRONTEND_URL', 'KORTIX_SPACE_ID', 'KORTIX_PARENT_SESSION_ID'];
/** Names Platinum refuses, and Kortix credentials no project secret may stand in for. */
const REFUSED = /^(PT_AGENT_.*|PI_WORKER_.*|LD_.*|HOME|USER|LOGNAME|KORTIX_.*)$/;
const VALUE_MAX = 32 * 1024;

/** The project variables Platinum takes, and the names it would refuse. */
export function projectEnv(vars: Record<string, string>): { env: Record<string, string>; refused: string[] } {
  const env: Record<string, string> = {};
  const refused: string[] = [];
  for (const [name, value] of Object.entries(vars)) {
    if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) && !REFUSED.test(name) && value.length <= VALUE_MAX && !value.includes('\0')) env[name] = value;
    else refused.push(name);
  }
  return { env, refused };
}

/** Why Platinum would refuse these variables together; null when it takes them. */
export function envRefusal(env: Record<string, string>): string | null {
  const names = Object.keys(env);
  if (names.length > 100) return `the agent gets ${names.length} variables; a Managed PI session takes 100. Grant it fewer secrets`;
  const bytes = names.reduce((n, name) => n + Buffer.byteLength(name) + Buffer.byteLength(env[name]!), 0);
  return bytes > 128 * 1024 ? "the agent's variables are over 128 KiB, the most a Managed PI session takes. Grant it fewer secrets" : null;
}

/** A new session's variables: its identity, and the project secrets its env names. */
export function createEnv(vars: Record<string, string>): { env: Record<string, string>; refused: string[] } {
  const secrets = (vars.KORTIX_PROJECT_SECRET_NAMES ?? '').split(',').filter((name) => name && vars[name] !== undefined);
  const { env, refused } = projectEnv(Object.fromEntries(secrets.map((name) => [name, vars[name]!])));
  for (const name of IDENTITY) if (vars[name]) env[name] = vars[name]!;
  return { env, refused };
}

/** The project variables a session holds and may no longer: each removed. */
export function revokedEnv(held: readonly string[], wanted: Record<string, string>): Record<string, null> {
  return Object.fromEntries(held.filter((name) => !IDENTITY.includes(name) && !Object.hasOwn(wanted, name)).map((name) => [name, null]));
}
