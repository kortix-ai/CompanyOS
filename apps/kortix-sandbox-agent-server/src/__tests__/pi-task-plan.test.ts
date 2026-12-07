import { describe, expect, test } from 'bun:test'
import { planSteps, updatePlan } from '../harness/pi/extensions/task-plan'
import { subagentContextFrom } from '../harness/pi/cloud-subagent'

describe('update_plan', () => {
  test('keeps well-formed steps, trims titles and drops the rest', () => {
    expect(
      planSteps([
        { title: '  Install   the repo ', status: 'completed' },
        { title: 'Install the command', status: 'in_progress' },
        { title: '', status: 'pending' },
        { title: 'Run setup', status: 'started' },
        'Run setup',
        { title: 'Run the setup', status: 'pending' },
      ]),
    ).toEqual([
      { title: 'Install the repo', status: 'completed' },
      { title: 'Install the command', status: 'in_progress' },
      { title: 'Run the setup', status: 'pending' },
    ])
  })

  test('caps the plan at 12 steps and a title at 120 characters', () => {
    const steps = planSteps(Array.from({ length: 20 }, (_, i) => ({ title: `${'x'.repeat(200)}${i}`, status: 'pending' })))
    expect(steps).toHaveLength(12)
    expect(steps?.[0]?.title).toHaveLength(120)
  })

  test('refuses an empty or malformed plan before any call', async () => {
    expect(planSteps([])).toBeNull()
    expect(planSteps('Install the repo')).toBeNull()
    const result = await updatePlan(null, [])
    expect(result.ok).toBe(false)
    expect(result.error?.kind).toBe('invalid')
  })

  test('without a control plane the plan is not saved', async () => {
    const result = await updatePlan(null, [{ title: 'Install the repo', status: 'in_progress' }])
    expect(result.ok).toBe(false)
    expect(result.error?.kind).toBe('failed')
  })

  test('only the boolean kortix.bot.task marks a Bot task', () => {
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1, 'kortix.bot.task': true })).botTask).toBe(true)
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1, 'kortix.bot.task': 'true' })).botTask).toBeUndefined()
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1 })).botTask).toBeUndefined()
  })
})
