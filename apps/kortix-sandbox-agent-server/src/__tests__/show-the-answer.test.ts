/** The blocks SHOW_THE_ANSWER teaches must render as written: a wrong example is copied into every answer. */
import { describe, expect, test } from 'bun:test'
import { harnessSystemPrompt } from '@/harness/pi/kortix-harness/prompt'
import { SHOW_THE_ANSWER } from '@/harness/pi/show-the-answer'
import { parseGenui } from '../../../../packages/sdk/src/genui'

const forms = [...SHOW_THE_ANSWER.matchAll(/^root = .+$|`(root = [^`]+)`/gm)].map((m) => m[1] ?? m[0])

describe('SHOW_THE_ANSWER', () => {
  test('reaches every agent a person talks to: it is in the harness prompt', () => {
    const prompt = harnessSystemPrompt({ skills: [], instructions: 'You are Ledger.' })
    expect(prompt).toContain(SHOW_THE_ANSWER)
    // The agent's own instructions still come last.
    expect(prompt.endsWith('You are Ledger.')).toBe(true)
    // An app is connected with a card in the chat, not with a pasted link.
    expect(prompt).toContain('show a `ConnectApps` card in a Kortix chat')
  })

  test('teaches the blocks that need no photo or lookup', () => {
    expect(forms.map((form) => /^root = (\w+)/.exec(form)![1])).toEqual(['StatRow', 'Table', 'Table', 'BarChart', 'PieChart', 'Compare', 'RankedList'])
  })

  test.each(forms)('%s', (form) => {
    const { root, issues } = parseGenui(form)
    expect(issues).toEqual([])
    expect(root).not.toBeNull()
  })
})
