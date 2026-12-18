import { describe, expect, test } from 'bun:test'
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent } from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { withModelStallGuard } from './model-stall'
import { isTransientModelError } from './transient-retry'

// A prod session: a model call got no byte for 10 min, the turn watchdog
// stopped the turn ("The session made no progress. Please try again.") and
// nothing retried it.
const model = { id: 'm', api: 'openai-completions', provider: 'kortix' } as Parameters<StreamFn>[0]
const partial = { role: 'assistant', content: [], api: 'openai-completions', provider: 'kortix', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 0 } as AssistantMessage

/** A provider stream that emits `start`, then stays silent until aborted, then reports the abort as pi-ai does. */
function silentProvider(): StreamFn {
  return (_m, _c, options) => {
    const s = createAssistantMessageEventStream()
    s.push({ type: 'start', partial })
    options?.signal?.addEventListener('abort', () => {
      s.push({ type: 'error', reason: 'aborted', error: { ...partial, stopReason: 'aborted', errorMessage: 'Request was aborted' } })
      s.end()
    })
    return s
  }
}

async function drain(stream: AsyncIterable<AssistantMessageEvent>) {
  const events: AssistantMessageEvent[] = []
  for await (const e of stream) events.push(e)
  return events
}

describe('withModelStallGuard', () => {
  test('a silent model call ends as a transient error that TransientRetry retries', async () => {
    let started = 0
    let ended = 0
    const guarded = withModelStallGuard(silentProvider(), () => 20, { callStarted: () => started++, callEnded: () => ended++ })
    const events = await drain(await guarded(model, { messages: [] } as never, {}))
    const last = events.at(-1)!
    expect(last.type).toBe('error')
    const error = (last as Extract<AssistantMessageEvent, { type: 'error' }>).error
    expect(error.stopReason).toBe('error')
    expect(error.errorMessage).toContain('timed out')
    expect(isTransientModelError(error)).toBe(true)
    expect([started, ended]).toEqual([1, 1])
  })

  test('a stop the caller asked for stays an abort and is not retried', async () => {
    const caller = new AbortController()
    const guarded = withModelStallGuard(silentProvider(), () => 60_000)
    const stream = await guarded(model, { messages: [] } as never, { signal: caller.signal })
    setTimeout(() => caller.abort(), 5)
    const last = (await drain(stream)).at(-1) as Extract<AssistantMessageEvent, { type: 'error' }>
    expect(last.reason).toBe('aborted')
    expect(isTransientModelError(last.error)).toBe(false)
  })

  test('a stream that keeps sending is never cut', async () => {
    const chatty: StreamFn = () => {
      const s = createAssistantMessageEventStream()
      let n = 0
      const tick = setInterval(() => {
        if (++n < 6) s.push({ type: 'text_delta', contentIndex: 0, delta: 'x', partial })
        else {
          clearInterval(tick)
          s.push({ type: 'done', reason: 'stop', message: partial })
          s.end()
        }
      }, 10)
      return s
    }
    const events = await drain(await withModelStallGuard(chatty, () => 30)(model, { messages: [] } as never, {}))
    expect(events.at(-1)!.type).toBe('done')
  })
})
