/**
 * Freehand's context and meter (microsoft/FreeHand `runtime/agent.py`
 * `load_transcript_if_edited`, `status_line`), on pi's `context` event, which
 * runs before every model call and decides what the call sends.
 *
 * - Before each call the framework writes the context it sends to
 *   `contextPath` (JSON, pi's message shape). The model may edit that file
 *   with bash. When the file changed since it was written, the edited messages
 *   replace every message the file held, and the messages added since (the
 *   current turn's model output and tool results) follow them: Freehand's
 *   `items = edited + tail`. The edit holds for every later call.
 * - Only the model's context changes. pi's session store, the transcript the
 *   person reads and the session log keep every message.
 * - A file that does not parse, or that breaks a tool call/result pair, is not
 *   adopted; the meter line says why.
 * - After each turn (one model call and its tool results) the framework appends
 *   one meter line: turn, context size, tokens so far, elapsed time. It is
 *   stored as a hidden message, so the history only grows: a provider that
 *   resumes a session by its history (Claude subscription models,
 *   `claude/sync.ts`) and the prompt cache both see a prefix that never changes.
 *
 * The edit is kept in `<contextPath>.edit.json`, so a restart of the daemon
 * keeps it; a store with fewer messages than the edit replaced drops it.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { InlineExtension } from '@earendil-works/pi-coding-agent'

type Block = { type: string; text?: string; id?: string; [key: string]: unknown }
export type ContextMessage = { role: string; content?: string | Block[]; toolCallId?: string; usage?: Usage; [key: string]: unknown }
type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }

interface Edit {
  /** The edited messages. */
  messages: ContextMessage[]
  /** How many of the store's messages they replace. */
  replaces: number
}

export const METER_TYPE = 'freehand-meter'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** Why `value` cannot be sent as a context, or null when it can. */
export function invalidContext(value: unknown): string | null {
  const messages = Array.isArray(value) ? value : (value as { messages?: unknown } | null)?.messages
  if (!Array.isArray(messages)) return 'expected a JSON array of messages'
  const calls = new Set<string>()
  const answered = new Set<string>()
  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== 'object' || typeof (message as ContextMessage).role !== 'string') return `message ${index} has no role`
    const { role, content, toolCallId } = message as ContextMessage
    if (role === 'assistant' && Array.isArray(content)) for (const block of content) if (block?.type === 'toolCall' && typeof block.id === 'string') calls.add(block.id)
    if (role === 'toolResult') {
      if (typeof toolCallId !== 'string' || !calls.has(toolCallId)) return `message ${index} is a tool result with no tool call before it`
      answered.add(toolCallId)
    }
  }
  const open = [...calls].filter((id) => !answered.has(id))
  return open.length > 0 ? `tool call ${open[0]} has no result` : null
}

function contextMessages(value: unknown): ContextMessage[] {
  return (Array.isArray(value) ? value : (value as { messages: ContextMessage[] }).messages) as ContextMessage[]
}

/** Freehand's status line, without cost: Kortix bills credits, which the box does not price. */
export function meterLine(input: { turn: number; context: number; window?: number; input: number; cached: number; output: number; elapsedMs: number }): string {
  const window = input.window ? ` / ${input.window.toLocaleString('en-US')}` : ''
  return (
    `[harness] turn ${input.turn} | context ${input.context.toLocaleString('en-US')}${window} tokens | ` +
    `total in ${input.input.toLocaleString('en-US')} (cached ${input.cached.toLocaleString('en-US')}) out ${input.output.toLocaleString('en-US')} | ` +
    `${(input.elapsedMs / 60_000).toFixed(1)} min elapsed`
  )
}

/** The meter's figures from the store's model messages: every message pi ever got back counts. */
export function meterFigures(messages: readonly ContextMessage[]) {
  let turn = 0
  let input = 0
  let cached = 0
  let output = 0
  let context = 0
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.usage) continue
    const usage = message.usage
    turn += 1
    input += (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
    cached += usage.cacheRead ?? 0
    output += usage.output ?? 0
    context = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.output ?? 0)
  }
  return { turn, input, cached, output, context }
}

/** `messages` with `line` appended to the last message as text; the original messages are not changed. */
function withLine(messages: ContextMessage[], line: string): ContextMessage[] {
  const last = messages[messages.length - 1]
  if (!last || last.role === 'assistant') return messages
  const content: Block[] = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : [...(last.content ?? [])]
  content.push({ type: 'text', text: line })
  return [...messages.slice(0, -1), { ...last, content }]
}

export interface FreehandContextOptions {
  contextPath: string
  now: () => number
  /** The model's context window, shown in the meter. */
  window: () => number | undefined
}

export function freehandContext(options: FreehandContextOptions): InlineExtension {
  const editPath = `${options.contextPath}.edit.json`
  const started = options.now()
  let edit: Edit | null = null
  let written: { sha: string; count: number } | null = null
  try {
    if (existsSync(editPath)) edit = JSON.parse(readFileSync(editPath, 'utf8')) as Edit
  } catch {
    edit = null
  }

  /** Adopt the file when the model changed it; returns a note for the meter line, or null. */
  const adopt = (): string | null => {
    if (!written || !existsSync(options.contextPath)) return null
    const raw = readFileSync(options.contextPath, 'utf8')
    if (sha(raw) === written.sha) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      written = { ...written, sha: sha(raw) }
      return `[harness] ${options.contextPath} was edited but is not valid JSON (${err instanceof Error ? err.message : String(err)}); the previous context is used.`
    }
    const invalid = invalidContext(parsed)
    if (invalid) {
      written = { ...written, sha: sha(raw) }
      return `[harness] ${options.contextPath} was edited but could not be loaded (${invalid}); the previous context is used.`
    }
    const messages = contextMessages(parsed)
    const before = edit ? edit.messages.length + (written.count - edit.replaces) : written.count
    edit = { messages, replaces: written.count }
    writeFileSync(editPath, JSON.stringify(edit))
    return `[harness] loaded your edited context (${before} -> ${messages.length} messages).`
  }

  return {
    name: 'freehand-context',
    hidden: true,
    factory: (pi) => {
      pi.on('context', (event) => {
        // The system prompt is the framework's: it stays at the head, outside the editable file.
        const all = event.messages as unknown as ContextMessage[]
        const head = all.filter((message) => message.role === 'system')
        const store = all.filter((message) => message.role !== 'system')
        if (edit && edit.replaces > store.length) edit = null
        const note = adopt()
        const sent = edit ? [...edit.messages, ...store.slice(edit.replaces)] : store
        mkdirSync(dirname(options.contextPath), { recursive: true })
        const raw = JSON.stringify(sent, null, 1)
        writeFileSync(options.contextPath, raw)
        written = { sha: sha(raw), count: store.length }
        // A note on an adopted edit goes with this call only: the edit already changed the history.
        return { messages: [...head, ...(note ? withLine(sent, note) : sent)] as never }
      })
      pi.on('turn_end', (event) => {
        const figures = meterFigures(event.context.contextMessages as unknown as ContextMessage[])
        const line = meterLine({ ...figures, window: options.window(), elapsedMs: options.now() - started })
        return { entries: [...event.entries, { type: 'custom_message' as const, customType: METER_TYPE, content: line, display: false }] }
      })
    },
  }
}
