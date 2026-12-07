/**
 * The Freehand harness for My Kortix (microsoft/FreeHand, arXiv 2612.02442):
 * a ~200-word descriptive prompt (`prompt.ts`), one `bash` tool whose timeout
 * the model sets, a context the model edits itself plus a meter
 * (`context.ts`), no automatic compaction and no runtime reminders. My Kortix
 * adds `monitor` (events after the turn ended, `monitor.ts`) and `agent`
 * (hand-offs to other Kortix agents). Kortix knowledge lives in skills the
 * model reads on demand.
 *
 * On for a top-level My Kortix session while the project's `freehand_harness`
 * flag is on (runtime.ts `freehand()`).
 */
import { join } from 'node:path'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { Type } from 'typebox'

export const FREEHAND_FLAG = 'freehand_harness'

/** My Kortix's slug and its pre-2026-10-30 slug (packages/shared/src/my-kortix-agent.ts `isMyKortixAgentName`; the box bundles no @kortix/shared module it does not copy). */
export const isMyKortixAgentName = (name: string | null | undefined) => name === 'mykortix' || name === 'meta'
/** The tools the model sees. Every other registered tool stays off. */
export const FREEHAND_TOOLS: readonly string[] = ['bash', 'monitor', 'agent']
export const FREEHAND_BASH_TIMEOUT_S = 120
export const FREEHAND_BASH_MAX_TIMEOUT_S = 86_400

export const freehandContextPath = (stateDir: string) => join(stateDir, 'freehand', 'context.json')

const schema = Type.Object(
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
 * Freehand's `bash` on pi's own: pi already kills the process group and returns
 * at once from a detached `nohup` job. Freehand changes the schema (`timeout_s`,
 * a required `description`) and gives every command a timeout, 120 s unless the
 * model sets one; pi's has none.
 */
export function createFreehandBash(piBash: AgentTool<any, any>): AgentTool<typeof schema, unknown> {
  return {
    ...piBash,
    description:
      'Run a bash command (bash -lc) in /workspace. Returns combined stdout+stderr and the exit code; the process group is killed after timeout_s seconds ' +
      `(default ${FREEHAND_BASH_TIMEOUT_S}). For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.`,
    parameters: schema,
    prepareArguments: undefined,
    execute: (toolCallId, params, signal, onUpdate) =>
      piBash.execute(toolCallId, { command: params.command, timeout: params.timeout_s ?? FREEHAND_BASH_TIMEOUT_S }, signal, onUpdate),
  }
}
