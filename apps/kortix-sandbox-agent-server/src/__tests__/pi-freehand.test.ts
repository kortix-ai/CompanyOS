import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFreehandBash } from '@/harness/pi/freehand'
import { freehandContext, invalidContext, meterLine, type ContextMessage } from '@/harness/pi/freehand/context'
import { createMonitorTool } from '@/harness/pi/freehand/monitor'
import { freehandSystemPrompt } from '@/harness/pi/freehand/prompt'

type Handler = (event: { messages: ContextMessage[] }) => { messages: ContextMessage[] }
type TurnEnd = (event: { entries: unknown[]; context: { contextMessages: ContextMessage[] } }) => { entries: Array<{ type: string; customType: string; content: string; display: boolean }> }

function hooks(path: string) {
  const handlers: Record<string, unknown> = {}
  const extension = freehandContext({ contextPath: path, now: () => 90_000, window: () => 1_000_000 })
  ;(extension as { factory: (pi: unknown) => void }).factory({ on: (name: string, fn: unknown) => (handlers[name] = fn) })
  return handlers as { context: Handler; turn_end: TurnEnd }
}
function contextHook(path: string) {
  const h = hooks(path)
  return (messages: ContextMessage[]) => h.context({ messages })
}

const user = (text: string): ContextMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const call = (id: string): ContextMessage => ({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'bash', arguments: {} }], usage: { input: 100, output: 10, cacheRead: 50 } })
const result = (id: string, text: string): ContextMessage => ({ role: 'toolResult', toolCallId: id, content: [{ type: 'text', text }] })
const texts = (messages: ContextMessage[]) => messages.map((m) => (Array.isArray(m.content) ? m.content.map((b) => b.text ?? b.type).join('|') : m.content))

describe('freehand context', () => {
  test('the model context is written before each call and sent unchanged', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fh-')), 'context.json')
    const sent = contextHook(path)([user('fix the test')]).messages
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([user('fix the test')])
    expect(sent).toEqual([user('fix the test')])
  })

  test('each turn appends one stored meter line, so the history only grows', () => {
    const turnEnd = hooks(join(mkdtempSync(join(tmpdir(), 'fh-')), 'context.json')).turn_end
    const ended = turnEnd({ entries: [], context: { contextMessages: [user('task'), call('a'), result('a', 'x')] } })
    expect(ended.entries).toEqual([{
      type: 'custom_message', customType: 'freehand-meter', display: false,
      content: '[harness] turn 1 | context 160 / 1,000,000 tokens | total in 150 (cached 50) out 10 | 0.0 min elapsed',
    }])
  })

  test('an edited file replaces what it held, and the messages added since follow it, on every later call', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fh-')), 'context.json')
    const hook = contextHook(path)
    const store = [user('task'), call('a'), result('a', 'huge log'.repeat(100))]
    hook(store)
    // The model prunes the tool output with bash during its next step.
    writeFileSync(path, JSON.stringify([user('task'), call('a'), result('a', 'log: 3 errors')]))
    store.push(call('b'), result('b', 'ok'))
    const sent = hook(store).messages
    expect(texts(sent)).toEqual(['task', 'toolCall', 'log: 3 errors', 'toolCall', 'ok|[harness] loaded your edited context (3 -> 3 messages).'])
    store.push(call('c'), result('c', 'done'))
    expect(texts(hook(store).messages).slice(0, 3)).toEqual(['task', 'toolCall', 'log: 3 errors'])
  })

  test('an edit that breaks a tool call/result pair is refused and the previous context is used', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fh-')), 'context.json')
    const hook = contextHook(path)
    const store = [user('task'), call('a'), result('a', 'out')]
    hook(store)
    writeFileSync(path, JSON.stringify([user('task'), call('a')]))
    const sent = hook(store).messages
    expect(texts(sent)[2]).toContain('out')
    expect(texts(sent)[2]).toContain('could not be loaded (tool call a has no result)')
  })

  test('invalidContext names the first problem', () => {
    expect(invalidContext({})).toBe('expected a JSON array of messages')
    expect(invalidContext([{ content: 'x' }])).toBe('message 0 has no role')
    expect(invalidContext([result('x', 'y')])).toBe('message 0 is a tool result with no tool call before it')
    expect(invalidContext([user('a'), call('a'), result('a', 'b')])).toBeNull()
  })

  test('the meter counts every model call', () => {
    expect(meterLine({ turn: 3, context: 12_345, window: 1_000_000, input: 50_000, cached: 40_000, output: 900, elapsedMs: 90_000 })).toBe(
      '[harness] turn 3 | context 12,345 / 1,000,000 tokens | total in 50,000 (cached 40,000) out 900 | 1.5 min elapsed',
    )
  })
})

describe('freehand bash', () => {
  test('every command gets a timeout: 120 s unless the model sets one', async () => {
    const seen: unknown[] = []
    const bash = createFreehandBash({ name: 'bash', label: 'bash', description: '', parameters: {} as never, execute: async (_id: string, args: unknown) => (seen.push(args), { content: [], details: undefined }) })
    await bash.execute('1', { command: 'ls', description: 'List files' })
    await bash.execute('2', { command: 'sleep 600', timeout_s: 900, description: 'Wait' })
    expect(seen).toEqual([{ command: 'ls', timeout: 120 }, { command: 'sleep 600', timeout: 900 }])
    expect(Object.keys((bash.parameters as { properties: object }).properties)).toEqual(['command', 'timeout_s', 'description'])
  })
})

describe('monitor', () => {
  test('each printed line reaches the session as a notice, then its exit does', async () => {
    const notices: Array<{ text: string; key: string }> = []
    const monitor = createMonitorTool({ cwd: tmpdir(), deliver: async (text, key) => void notices.push({ text, key }) })
    const started = await monitor.execute('1', { command: 'echo READY; echo ERROR one', description: 'server log' })
    expect(started.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('started, process group') })
    for (let i = 0; i < 50 && notices.length < 2; i++) await Bun.sleep(100)
    expect(notices[0]!.text).toMatch(/^This message is from the platform, not from the user.\nMonitor m1-\w+ \(server log\):\nREADY\nERROR one$/)
    expect(notices[1]!.text).toContain('It ended (exit 0).')
    expect(new Set(notices.map((n) => n.key)).size).toBe(2)
  })

  test('the deadline stops a watch that never ends', async () => {
    const notices: string[] = []
    const monitor = createMonitorTool({ cwd: tmpdir(), deliver: async (text) => void notices.push(text) })
    await monitor.execute('1', { command: 'sleep 30', description: 'idle', timeout_ms: 1_000 })
    for (let i = 0; i < 40 && notices.length < 1; i++) await Bun.sleep(100)
    expect(notices[0]).toContain('It expired after 1s and stopped.')
  })
})

describe('freehand prompt', () => {
  test('is descriptive, always carries the Kortix reference, and lists each skill with what it is for', () => {
    const prompt = freehandSystemPrompt({
      contextPath: '/state/freehand/context.json',
      skills: [
        { name: 'kortix-system', dir: '/opt/kortix/managed-skills/kortix-system', description: 'Operate Kortix workspaces.' },
        { name: 'kortix-goals', dir: '/opt/kortix/managed-skills/kortix-goals', description: 'Goals that run until verified.' },
      ],
      kortixSystem: '## The model\n- A workspace has a config, kortix.yaml.',
      session: { sessionId: 's1', projectId: 'p1' },
    })
    expect(prompt).toContain('How Kortix works (the kortix-system skill, always loaded):\n\n## The model\n- A workspace has a config, kortix.yaml.')
    expect(prompt).toContain('- kortix-goals (/opt/kortix/managed-skills/kortix-goals/SKILL.md): Goals that run until verified.')
    expect(prompt).toContain('Tools: bash, monitor, agent.')
    expect(prompt).toContain('Your editable context is stored in /state/freehand/context.json.')
    expect(prompt).not.toContain('cloud dev environment')
  })

  test('a dev-environment box says where the repo, its setup and the session branch are', () => {
    const prompt = freehandSystemPrompt({ contextPath: '/c.json', skills: [], devEnv: { setupNotePath: '/tmp/kortix/workspace-setup.md', branch: 's-123' } })
    expect(prompt).toContain("Your computer is also the person's cloud dev environment. /workspace is kept for this session")
    expect(prompt).toContain('/tmp/kortix/workspace-setup.md lists them with their status and log.')
    expect(prompt).toContain('commit and git push to the session branch s-123.')
    expect(prompt).toContain('Secrets the person shared with this session are environment variables.')
  })
})
