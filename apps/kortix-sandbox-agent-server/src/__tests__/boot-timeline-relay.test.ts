import { BootTimelineRelayBodySchema } from '@kortix/api-contract/runtime-relay'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { __resetBootTimelineRelayForTests, relayBootTimelineToApi } from '@/harness/shared/boot-timeline-relay'

const BASE_ENV = {
  KORTIX_PROJECT_ID: 'proj-1',
  KORTIX_SESSION_ID: 'sess-1',
  KORTIX_TOKEN: 'sandbox-token-abc',
  KORTIX_API_URL: 'https://api.kortix.test/v1',
}

const TIMELINE = [
  { label: 'repo-materialized', atMs: 6686 },
  { label: 'runtime-session-created', atMs: 12066 },
]

const realFetch = globalThis.fetch
const realEnv = { ...process.env }

function setEnv(env: Record<string, string | undefined>) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('KORTIX_')) delete process.env[key]
  }
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) process.env[k] = v
  }
}

beforeEach(() => {
  __resetBootTimelineRelayForTests()
})

async function flush() {
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

afterEach(() => {
  // Module-level state: clear it on the way OUT too, or the next file in this
  // bun process inherits it (see test-state-reset-tripwire.test.ts).
  __resetBootTimelineRelayForTests()
  globalThis.fetch = realFetch
  process.env = { ...realEnv }
})

describe('relayBootTimelineToApi', () => {
  test('POSTs the timeline to /v1/platform/boot-timeline with a bearer token', async () => {
    setEnv(BASE_ENV)
    const calls: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    relayBootTimelineToApi(TIMELINE)
    await flush()

    expect(calls.length).toBe(1)
    const call = calls[0]!
    expect(call.url).toBe('https://api.kortix.test/v1/platform/boot-timeline')
    expect(call.init.method).toBe('POST')
    const headers = call.init.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer sandbox-token-abc')
    const body = JSON.parse(call.init.body as string)
    expect(body.session_id).toBe('sess-1')
    expect(body.timeline).toEqual(TIMELINE)
    expect(body.project_id).toBeUndefined()
  })

  test.each([
    JSON.stringify({ kind: 'crash', wait_status: 23, run_age_s: 42, restart_count: 3 }),
    'invalid-json',
    JSON.stringify({ kind: 'crash', restart_count: 3, content: 'must-not-leak' }),
    'x'.repeat(513),
  ])('relays only validated bounded stop evidence: %s', async (observation) => {
    setEnv({ ...BASE_ENV, KORTIX_DAEMON_STOP_OBSERVATION: observation })
    const requests: Request[] = []
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(new Request(String(input), init))
      return new Response('{}')
    }, { preconnect: realFetch.preconnect })
    relayBootTimelineToApi(TIMELINE)
    relayBootTimelineToApi(TIMELINE)
    await flush()
    expect(requests).toHaveLength(1)
    const body = BootTimelineRelayBodySchema.parse(await requests[0]!.json())
    expect(body.timeline).toEqual(TIMELINE)
    if (observation.includes('wait_status')) {
      expect(body.daemon_stop).toEqual(JSON.parse(observation))
    } else {
      expect(body.daemon_stop).toBeUndefined()
    }
  })

  test('is a silent no-op without a control plane (self-host / local dev)', async () => {
    // relay-context.test.ts owns the per-variable table; this row proves the
    // relay consults it.
    setEnv({ ...BASE_ENV, KORTIX_API_URL: undefined })
    const calls: string[] = []
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    relayBootTimelineToApi(TIMELINE)
    await flush()

    expect(calls).toEqual([])
  })

  test('is a no-op for an empty timeline (nothing worth persisting)', async () => {
    setEnv(BASE_ENV)
    const calls: string[] = []
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    relayBootTimelineToApi([])
    await flush()

    expect(calls).toEqual([])
  })

  test.each([
    ['the network call rejects', async () => {
      throw new Error('network unreachable')
    }],
    ['the server answers 500', async () => new Response('{"error":"nope"}', { status: 500 })],
  ])('never throws and never blocks the caller when %s', async (_name, impl) => {
    setEnv(BASE_ENV)
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return impl()
    }) as unknown as typeof fetch

    const started = Date.now()
    expect(() => relayBootTimelineToApi(TIMELINE)).not.toThrow()
    expect(Date.now() - started).toBeLessThan(50)
    await flush()
    expect(calls).toBe(1)
  })

  test('relays at most once per boot even though startSessionRuntime has two ready exits', async () => {
    setEnv(BASE_ENV)
    let posts = 0
    globalThis.fetch = (async () => {
      posts++
      return new Response('{"ok":true}', { status: 200 })
    }) as unknown as typeof fetch

    relayBootTimelineToApi(TIMELINE)
    relayBootTimelineToApi(TIMELINE)
    relayBootTimelineToApi(TIMELINE)
    await flush()

    expect(posts).toBe(1)
  })
})
