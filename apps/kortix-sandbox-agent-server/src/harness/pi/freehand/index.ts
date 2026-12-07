/**
 * `freehand`: a built-in extension that runs the Freehand agent harness
 * (microsoft/FreeHand, arXiv 2612.02442) for any agent whose config lists it
 * (`CompiledAgent.extensions: ['freehand']`). The API lists it for My Kortix
 * while the project's `freehand_harness` flag is on (apps/api
 * `buildMyKortixConfig`), together with the agent settings Freehand implies:
 * `variant: 'high'`, `codemode: 'off'` and a `tools` allowlist of bash,
 * monitor and agent.
 *
 * The extension owns everything else:
 * - a short descriptive system prompt, static for the session (`prompt.ts`);
 *   the turn's date and the API's per-turn context go in as one hidden message
 * - `bash` with Freehand's schema: `timeout_s` (default 120 s) and a required
 *   plain-language `description`. It replaces pi's `bash` by name and runs it.
 * - `monitor`: events after the turn ended (`monitor.ts`)
 * - the model-editable context and the meter (`context.ts`)
 * - the agent's own prompt, kept as the `kortix-my-kortix` skill it reads on demand
 *
 * The runtime reads the list for two harness settings only: no threshold
 * compaction and no follow-through reminders (runtime.ts `builtinExtension`).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { freehandContext } from './context'
import { createMonitorTool, type DeliverNotice } from './monitor'
import { freehandSystemPrompt } from './prompt'

export const FREEHAND_EXTENSION = 'freehand'
export const FREEHAND_BASH_TIMEOUT_S = 120
export const FREEHAND_BASH_MAX_TIMEOUT_S = 86_400

export const freehandContextPath = (stateDir: string) => join(stateDir, 'freehand', 'context.json')

/**
 * The agent's own prompt names tools of the standard harness. Under Freehand each one is a `kortix`
 * command run with bash (the platform tools themselves wrap these commands: services/tools/platform).
 */
export const TOOL_MAP = [
  '> Your tools are bash, monitor and agent, and your computer is a dev environment: you work on the workspace files yourself. Where this guide says your computer has no workspace files or that code goes to another agent, that does not apply to you.',
  '> This guide also names tools of another harness; with bash, each is a `kortix` command (add `--json` to read the result):',
  '> kortix_agents → `kortix agents` · kortix_sessions → `kortix sessions` · kortix_schedules → `kortix loops`, `kortix triggers` · kortix_connectors → `kortix connectors`',
  '> kortix_people → `kortix members` · kortix_access → `kortix access` · kortix_usage → `kortix billing` · kortix_change_requests → `kortix cr` · kortix_memory → the memory skills',
  "> web_search, scrape_webpage → `kortix connectors call kortix_toolbox <action> '<json>'` · send_message, list_agents → `kortix sessions` · question → ask in your reply and end your turn · show → link the file or artifact in your reply",
].join('\n')

const bashSchema = Type.Object(
  {
    command: Type.String({ minLength: 1 }),
    timeout_s: Type.Optional(Type.Integer({ minimum: 1, maximum: FREEHAND_BASH_MAX_TIMEOUT_S, description: 'seconds before the command is killed' })),
    description: Type.String({
      description:
        "Required: a clear, concise description of what this command does, in active voice and in the person's language. Never use words like 'complex' or 'risk'; just describe what it does. " +
        "Use plain words, not internal reasoning. Do not echo the command's text, flags or file paths: the person often reads this description without seeing the command. " +
        "For simple commands keep it brief (about 5-10 words): ls -> 'List files in current directory'; git status -> 'Show working tree status'. " +
        'For commands harder to parse at a glance (pipes, obscure flags), add enough context to clarify what they do.',
    }),
  },
  { additionalProperties: false },
)

/**
 * Freehand's `bash` on pi's own: pi already kills the process group and returns at once from a
 * detached `nohup` job. Freehand changes the schema and gives every command a timeout, 120 s
 * unless the model sets one; pi's has none.
 */
export function createFreehandBash(piBash: AgentTool<any, any>): AgentTool<typeof bashSchema, unknown> {
  return {
    ...piBash,
    description:
      'Run a bash command (bash -lc) in /workspace. Returns combined stdout+stderr and the exit code; the process group is killed after timeout_s seconds ' +
      `(default ${FREEHAND_BASH_TIMEOUT_S}). For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.`,
    parameters: bashSchema,
    prepareArguments: undefined,
    execute: (toolCallId, params, signal, onUpdate) =>
      piBash.execute(toolCallId, { command: params.command, timeout: params.timeout_s ?? FREEHAND_BASH_TIMEOUT_S }, signal, onUpdate),
  }
}

/** What the extension reads from the runtime. Every getter is read when it is used. */
export interface FreehandHost {
  workspace: string
  stateDir: string
  now: () => number
  /** pi's own `bash`, bound to this sandbox and its shell environment. */
  piBash: AgentTool<any, any>
  /** Every skill the agent may read. */
  skills: () => Array<{ name: string; dir: string; description?: string }>
  /** The agent's own prompt (the API's compiled `prompt`), kept as a skill. */
  agentPrompt: () => string | undefined
  session?: { sessionId: string; projectId?: string; webLink?: string }
  /** The box is a dev environment (a workspace volume): the prompt says where the repo and its setup are. */
  devEnv?: { setupNotePath: string; branch?: string }
  /** The turn's per-turn context: the date, the API's `system` text, the ultracode line. */
  turnContext: () => string
  contextWindow: () => number | undefined
  deliver: DeliverNotice
}

/** A SKILL.md without its frontmatter, or undefined when it cannot be read. */
export function readSkillBody(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim() || undefined
  } catch {
    return undefined
  }
}

/** The agent's own prompt as a skill folder; returns the folder. */
function writeGuideSkill(stateDir: string, guide: string): string {
  const dir = join(stateDir, 'freehand', 'skills', 'kortix-my-kortix')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: kortix-my-kortix\ndescription: "How My Kortix works for the person: voice, rights, asking before actions that affect others, hand-offs, follow-through, automations, goals, memory and a plain-language map of Kortix."\n---\n${TOOL_MAP}\n\n${guide}\n`,
  )
  return dir
}

/**
 * The extensions, and the system prompt the runtime records as the agent's own (runtime.ts
 * `systemPrompt`), so the transcript, the session log and the request all carry the same prompt.
 */
export function freehandExtension(host: FreehandHost): { extensions: InlineExtension[]; systemPrompt: () => string } {
  const contextPath = freehandContextPath(host.stateDir)
  let prompt: string | null = null
  const systemPrompt = () => {
    if (prompt) return prompt
    const skills = host.skills()
    const guide = host.agentPrompt()?.trim()
    if (guide) skills.push({ name: 'kortix-my-kortix', dir: writeGuideSkill(host.stateDir, guide), description: 'How you work as My Kortix: voice, rights, asking before actions that affect others, hand-offs, follow-through, automations, goals and memory.' })
    // The Kortix reference is always in context: read from the live managed skills at session start.
    const system = skills.find((skill) => skill.name === 'kortix-system')
    const kortixSystem = system ? readSkillBody(join(system.dir, 'SKILL.md')) : undefined
    prompt = freehandSystemPrompt({ contextPath, skills, kortixSystem, session: host.session, devEnv: host.devEnv })
    return prompt
  }
  return { systemPrompt, extensions: [
    {
      name: FREEHAND_EXTENSION,
      hidden: true,
      factory: (pi) => {
        pi.registerTool(createFreehandBash(host.piBash) as never)
        pi.registerTool(createMonitorTool({ cwd: host.workspace, deliver: host.deliver }) as never)
        // Runs after the runtime's own turn hook: the prompt stays the session's own, the turn's context is a message.
        pi.on('before_agent_start', () => ({
          systemPrompt: systemPrompt(),
          message: { customType: 'kortix-turn-context', content: host.turnContext(), display: false },
        }))
      },
    },
    freehandContext({ contextPath, now: host.now, window: host.contextWindow }),
  ] }
}
