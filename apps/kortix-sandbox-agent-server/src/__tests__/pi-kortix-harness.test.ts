import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { createHarnessBash } from '@/harness/pi/kortix-harness'
import { createMonitorTool } from '@/harness/pi/kortix-harness/monitor'
import { harnessSystemPrompt } from '@/harness/pi/kortix-harness/prompt'

describe('harness bash', () => {
  test('every command gets a timeout: 120 s unless the model sets one', async () => {
    const seen: unknown[] = []
    const bash = createHarnessBash({ name: 'bash', label: 'bash', description: '', parameters: {} as never, execute: async (_id: string, args: unknown) => (seen.push(args), { content: [], details: undefined }) })
    await bash.execute('1', { command: 'ls', description: 'List files' })
    await bash.execute('2', { command: 'sleep 600', timeout: 900, description: 'Wait' })
    expect(seen).toEqual([{ command: 'ls', timeout: 120 }, { command: 'sleep 600', timeout: 900 }])
    expect(Object.keys((bash.parameters as { properties: object }).properties)).toEqual(['command', 'timeout', 'description'])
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

describe('harness prompt', () => {
  test('has Claude Code\'s sections, cloud-first, lists each skill with what it is for (read on demand, never inlined), and ends with the agent\'s own instructions', () => {
    const prompt = harnessSystemPrompt({
      instructions: 'You are the release agent.',
      skills: [
        { name: 'kortix-system', dir: '/opt/kortix/managed-skills/kortix-system', description: 'Operate Kortix workspaces.' },
        { name: 'kortix-goals', dir: '/opt/kortix/managed-skills/kortix-goals', description: 'Goals that run until verified.' },
      ],
    })
    expect(prompt).toContain('kortix-system is the complete Kortix reference.')
    expect(prompt).not.toContain('## The model')
    expect(prompt).toContain('- kortix-goals (/opt/kortix/managed-skills/kortix-goals/SKILL.md): Goals that run until verified.')
    expect(prompt).toStartWith('You are a Kortix agent, running in the cloud on Kortix.')
    for (const section of ['# Harness', '# Your computer', '# Skills', '# Context management']) expect(prompt).toContain(`\n${section}\n`)
    expect(prompt).toContain('monitor runs a command in the background')
    expect(prompt).toContain('The `kortix` CLI acts as the person')
    expect(prompt).toEndWith('\n\nYou are the release agent.')
    expect(prompt).not.toContain('cloud dev environment')
  })

  test('a dev-environment box says where the repo, its setup and the session branch are', () => {
    const prompt = harnessSystemPrompt({ skills: [], devEnv: { setupNotePath: '/tmp/kortix/workspace-setup.md', branch: 's-123' } })
    expect(prompt).toContain("It is also the person's cloud dev environment. /workspace is kept for this session")
    expect(prompt).toContain('/tmp/kortix/workspace-setup.md lists them with their status and log.')
    expect(prompt).toContain('commit and git push to the session branch s-123.')
    expect(prompt).toContain('Secrets the person shared with this session are environment variables.')
  })
})
