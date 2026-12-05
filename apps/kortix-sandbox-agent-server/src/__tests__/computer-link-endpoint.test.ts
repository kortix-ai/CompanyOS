import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMPUTER_LINK_CLOSE_REFUSED,
  COMPUTER_LINK_CLOSE_SUPERSEDED,
  COMPUTER_LINK_MAX_FRAME,
  COMPUTER_LINK_PATH,
  COMPUTER_LINK_TICKET,
  COMPUTER_STATUS_PATH,
  ComputerFrameKind,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
  parseComputerRequest,
  type ComputerHello,
  type ComputerLinkStatus,
  type ComputerRequest,
  type ComputerStat,
} from '@kortix/api-contract/computer-link'
import { KORTIX_USER_CONTEXT_HEADER } from '@/lib/kortix-api/kortix-user-context'
import { startProxy, type ProxyServer } from '@/app/server'
import { ComputerFsError } from '@/services/computer-link/computer-fs'
import { createComputerLinkService, type ComputerLinkService } from '@/services/computer-link/service'
import { TEST_SANDBOX_TOKEN, fakeHarness, signTestUserContext, testConfig } from './helpers/daemon-test-app'

// The `/computer` mount needs root and FUSE, and mapping paths writes `/Users`
// on the host: the daemon start runs against this stand-in, in the
// production shape (`mount.ts`).
const mountCalls: Array<{ mountPoint: string; uid: number; gid: number }> = []
const mapCalls: Array<{ paths: string[]; mountPoint: string }> = []
let mountAnswer: 'mounted' | 'failed' = 'mounted'
mock.module('@/services/computer-link/mount', () => ({
  mountComputer: async (_fs: unknown, opts: { mountPoint: string; uid: number; gid: number }) => {
    mountCalls.push(opts)
    return mountAnswer === 'mounted' ? { stop: async () => {} } : { failed: 'fuse: /dev/fuse is not available' }
  },
  mapComputerPaths: async (paths: string[], mountPoint: string) => {
    mapCalls.push({ paths, mountPoint })
    return { mapped: paths, skipped: [] }
  },
}))

const HELLO: ComputerHello = {
  v: 1,
  os: 'macos',
  hostname: 'test-mac',
  user: 'ada',
  home: '/Users/ada',
  mapPaths: ['/Users', '/var/folders', '/private/var/folders'],
  readOnly: false,
  clipboard: true,
  open: true,
  notify: true,
  agentVersion: '1.0.0',
}

const STAT: ComputerStat = { type: 'file', size: 5, mode: 0o644, mtimeMs: 1000, atimeMs: 1000, ctimeMs: 1000, ino: 7, nlink: 1 }

const userContext = () =>
  signTestUserContext({ userId: 'user_1', sandboxId: 'sandbox_1', sandboxRole: 'owner' }, TEST_SANDBOX_TOKEN)

type Answer = { ok: true; result: Record<string, unknown>; bytes?: Uint8Array } | { ok: false; error: { code: string; message: string; refused?: boolean } }

/** The person's computer agent: dials the link and answers requests. */
class FakeComputer {
  readonly ws: WebSocket
  readonly requests: Array<{ id: number; request: ComputerRequest; bytes: Uint8Array }> = []
  readonly cancels: number[] = []
  readonly pings: number[] = []
  readonly opened: Promise<void>
  readonly closed: Promise<{ code: number; reason: string }>
  answer: ((request: ComputerRequest, bytes: Uint8Array) => Answer | null) | null = null
  pong = true

  constructor(port: number, ticket: string, ctx: string | null = userContext()) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${COMPUTER_LINK_PATH}?ticket=${encodeURIComponent(ticket)}`, {
      headers: ctx ? { [KORTIX_USER_CONTEXT_HEADER]: ctx } : {},
    } as unknown as string[])
    this.ws.binaryType = 'arraybuffer'
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve()
      this.ws.onerror = () => reject(new Error('dial failed'))
    })
    this.closed = new Promise((resolve) => {
      this.ws.onclose = (event) => resolve({ code: event.code, reason: event.reason })
    })
    this.ws.onmessage = (event) => {
      const frame = decodeComputerFrame(new Uint8Array(event.data as ArrayBuffer))
      if (!frame) throw new Error('the daemon sent a malformed frame')
      if (frame.kind === ComputerFrameKind.PING) {
        this.pings.push(frame.id)
        if (this.pong) this.ws.send(encodeComputerFrame(ComputerFrameKind.PONG, frame.id))
      } else if (frame.kind === ComputerFrameKind.CANCEL) {
        this.cancels.push(frame.id)
      } else if (frame.kind === ComputerFrameKind.REQUEST) {
        const message = decodeComputerMessage(frame.body)!
        const request = parseComputerRequest(message.json)!
        const bytes = new Uint8Array(message.bytes)
        this.requests.push({ id: frame.id, request, bytes })
        const answer = this.answer?.(request, bytes)
        if (answer) this.respond(frame.id, answer)
      }
    }
  }

  respond(id: number, answer: Answer): void {
    const json = answer.ok ? { ok: true, result: answer.result } : { ok: false, error: answer.error }
    const bytes = answer.ok ? answer.bytes : undefined
    this.ws.send(encodeComputerFrame(ComputerFrameKind.RESPONSE, id, encodeComputerMessage(json, bytes)))
  }

  hello(over: Partial<ComputerHello> = {}): void {
    this.ws.send(encodeComputerFrame(ComputerFrameKind.HELLO, 0, new TextEncoder().encode(JSON.stringify({ ...HELLO, ...over }))))
  }
}

/** The Kortix API's `POST /v1/computer/link`. */
let api: ReturnType<typeof Bun.serve>
let posts: Array<{ ticket: string; authorization: string | null; userAgent: string | null }>
let apiAnswer: (ticket: string) => Response
let daemon: ProxyServer
let service: ComputerLinkService
let started: { stop(): Promise<void>; started: Promise<void> } | null

function startDaemon(opts: Parameters<typeof createComputerLinkService>[1] = {}): void {
  const cfg = testConfig({ servicePort: 0, workspace: '/tmp', apiUrl: `http://127.0.0.1:${api.port}/v1` })
  service = createComputerLinkService(cfg, { helloTimeoutMs: 400, requestTimeoutMs: 400, ...opts })
  daemon = startProxy(cfg, fakeHarness(), Date.now(), { timeline: [] }, undefined, null, service)
}

const savedStateDir = process.env.KORTIX_RUNTIME_STATE_DIR
let stateDir: string

beforeEach(() => {
  // The daemon start writes the shims and the `kortixd local` socket here.
  stateDir = mkdtempSync(join(tmpdir(), 'kortixd-link-'))
  process.env.KORTIX_RUNTIME_STATE_DIR = stateDir
  posts = []
  started = null
  mountCalls.length = 0
  mapCalls.length = 0
  mountAnswer = 'mounted'
  apiAnswer = () => Response.json({ status: 'unavailable', reason: 'computer_offline', message: 'Your computer is offline.' })
  api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      if (req.method !== 'POST' || url.pathname !== '/v1/computer/link') return new Response('not found', { status: 404 })
      const body = (await req.json()) as { ticket: string }
      posts.push({ ticket: body.ticket, authorization: req.headers.get('authorization'), userAgent: req.headers.get('user-agent') })
      return apiAnswer(body.ticket)
    },
  })
})

afterEach(async () => {
  await started?.stop()
  service.link.stop()
  await daemon.stop()
  api.stop(true)
  if (savedStateDir === undefined) delete process.env.KORTIX_RUNTIME_STATE_DIR
  else process.env.KORTIX_RUNTIME_STATE_DIR = savedStateDir
  rmSync(stateDir, { recursive: true, force: true })
})

/** The real flow: the API is asked, it tells the computer, the computer dials with the ticket and says hello. */
async function linkComputer(over: Partial<ComputerHello> = {}): Promise<FakeComputer> {
  let dialed: FakeComputer | null = null
  apiAnswer = (ticket) => {
    dialed = new FakeComputer(daemon.port, ticket)
    void dialed.opened.then(() => dialed!.hello(over))
    return Response.json({ status: 'linking', computer: { name: 'test-mac', os: 'macos' } })
  }
  expect(await service.link.ready(3000)).toBe(true)
  return dialed!
}

async function getStatus(query = ''): Promise<ComputerLinkStatus> {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_STATUS_PATH}${query}`, {
    headers: { [KORTIX_USER_CONTEXT_HEADER]: userContext() },
  })
  expect(res.status).toBe(200)
  return (await res.json()) as ComputerLinkStatus
}

describe('the link endpoint', () => {
  test('a dial needs the signed user context and the current ticket', async () => {
    startDaemon()
    // No ticket was minted yet: every ticket is wrong.
    const before = await fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_LINK_PATH}?ticket=${'a'.repeat(43)}`, {
      headers: { upgrade: 'websocket', connection: 'Upgrade', [KORTIX_USER_CONTEXT_HEADER]: userContext() },
    })
    expect(before.status).toBe(403)

    expect(await service.link.ready(0)).toBe(false)
    await Bun.sleep(50)
    const ticket = posts[0]!.ticket
    expect(ticket).toMatch(COMPUTER_LINK_TICKET)
    expect(posts[0]!.authorization).toBe(`Bearer ${TEST_SANDBOX_TOKEN}`)
    expect(posts[0]!.userAgent).toBeTruthy()

    const upgrade = (query: string, ctx: string | null) =>
      fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_LINK_PATH}${query}`, {
        headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...(ctx ? { [KORTIX_USER_CONTEXT_HEADER]: ctx } : {}) },
      })
    expect((await upgrade(`?ticket=${ticket}`, null)).status).toBe(401)
    expect((await upgrade(`?ticket=${ticket}`, signTestUserContext({ userId: 'u', sandboxId: 's', sandboxRole: 'owner' }, 'another-token'))).status).toBe(401)
    expect((await upgrade(`?ticket=${'b'.repeat(43)}`, userContext())).status).toBe(403)
    expect((await upgrade('', userContext())).status).toBe(403)

    const computer = new FakeComputer(daemon.port, ticket)
    await computer.opened
    computer.hello()
    await Bun.sleep(50)
    expect(service.link.linked()).toBe(true)
    expect(service.link.hello()?.hostname).toBe('test-mac')
  })

  test('the newest ticket and the one before it are accepted, an older one is not', async () => {
    startDaemon()
    const status = (ticket: string) =>
      fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_LINK_PATH}?ticket=${ticket}`, {
        headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', [KORTIX_USER_CONTEXT_HEADER]: userContext() },
      }).then((res) => res.status)
    // Each link that closes leaves the next need to ask again, with a fresh ticket.
    for (let i = 0; i < 3; i++) {
      const computer = await linkComputer()
      computer.ws.close(1000, 'idle')
      await computer.closed
      await Bun.sleep(30)
    }
    const [first, second, third] = posts.map((p) => p.ticket)
    expect(new Set([first, second, third]).size).toBe(3)
    expect(await status(first!)).toBe(403)
    expect(await status(second!)).toBe(101)
    expect(await status(third!)).toBe(101)
  })

  test('the first frame must be HELLO, within the hello timeout; text and malformed frames close the link', async () => {
    startDaemon()
    service.link.ready(0)
    await Bun.sleep(30)
    const ticket = posts[0]!.ticket

    const ping = new FakeComputer(daemon.port, ticket)
    await ping.opened
    ping.ws.send(encodeComputerFrame(ComputerFrameKind.PING, 1))
    expect((await ping.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)

    const silent = new FakeComputer(daemon.port, ticket)
    await silent.opened
    const t0 = Date.now()
    expect((await silent.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350)

    const text = new FakeComputer(daemon.port, ticket)
    await text.opened
    text.hello()
    text.ws.send('{"hello":1}')
    expect((await text.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)

    const bad = new FakeComputer(daemon.port, ticket)
    await bad.opened
    bad.hello()
    bad.ws.send(new Uint8Array([99, 0, 0, 0, 1]))
    expect((await bad.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)

    const wrongVersion = new FakeComputer(daemon.port, ticket)
    await wrongVersion.opened
    wrongVersion.ws.send(encodeComputerFrame(ComputerFrameKind.HELLO, 0, new TextEncoder().encode(JSON.stringify({ ...HELLO, v: 2 }))))
    expect((await wrongVersion.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)
    expect(service.link.linked()).toBe(false)
  })

  test('a newer link replaces the old one; requests in flight on the old one fail with EIO', async () => {
    startDaemon()
    const first = await linkComputer()
    const pending = service.link.lstat('/Users/ada/a.png').catch((e: unknown) => e)
    await Bun.sleep(30)
    expect(first.requests.length).toBe(1)

    const second = new FakeComputer(daemon.port, posts.at(-1)!.ticket)
    await second.opened
    expect((await first.closed).code).toBe(COMPUTER_LINK_CLOSE_SUPERSEDED)
    const err = await pending
    expect(err).toBeInstanceOf(ComputerFsError)
    expect((err as ComputerFsError).code).toBe('EIO')

    second.hello({ hostname: 'second-mac' })
    second.answer = () => ({ ok: true, result: { ...STAT } })
    await Bun.sleep(30)
    expect(service.link.hello()?.hostname).toBe('second-mac')
    expect(await service.link.lstat('/Users/ada/a.png')).toEqual(STAT)
    expect(second.requests.map((r) => r.request.op)).toEqual(['fs.lstat'])
  })
})

describe('the link as ComputerFs', () => {
  test('every method round-trips, file bytes included', async () => {
    startDaemon()
    const computer = await linkComputer()
    const file = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251)
    const written: Array<{ offset: number; bytes: number[] }> = []
    computer.answer = (request, bytes) => {
      switch (request.op) {
        case 'fs.lstat':
          return request.path === '/Users/ada/missing'
            ? { ok: false, error: { code: 'ENOENT', message: 'no such file' } }
            : { ok: true, result: { ...STAT } }
        case 'fs.readdir':
          return { ok: true, result: { entries: [{ ...STAT, name: 'a.png' }, { ...STAT, type: 'dir', name: 'Desktop' }] } }
        case 'fs.readlink':
          return { ok: true, result: { target: '/Users/ada/real' } }
        case 'fs.pread':
          return { ok: true, result: { size: file.byteLength, mtimeMs: 1000 }, bytes: file.subarray(request.offset, request.offset + request.length) }
        case 'fs.pwrite':
          written.push({ offset: request.offset, bytes: [...bytes] })
          return { ok: true, result: { written: bytes.byteLength } }
        case 'fs.create':
        case 'fs.truncate':
        case 'fs.utimes':
        case 'fs.mkdir':
          return { ok: true, result: { ...STAT, size: request.op === 'fs.truncate' ? request.size : STAT.size } }
        case 'fs.unlink':
          return { ok: false, error: { code: 'EACCES', message: 'the computer keeps ~/.ssh private', refused: true } }
        case 'fs.rmdir':
        case 'fs.rename':
          return { ok: true, result: {} }
        default:
          return null
      }
    }
    const fs = service.link
    expect(await fs.lstat('/Users/ada/a.png')).toEqual(STAT)
    const missing = await fs.lstat('/Users/ada/missing').catch((e: unknown) => e)
    expect(missing).toMatchObject({ code: 'ENOENT', refused: false })
    expect((await fs.readdir('/Users/ada')).map((e) => [e.name, e.type])).toEqual([['a.png', 'file'], ['Desktop', 'dir']])
    expect(await fs.readlink('/Users/ada/link')).toBe('/Users/ada/real')

    const read = await fs.pread('/Users/ada/a.png', 1024 * 1024, 1024 * 1024)
    expect(read.size).toBe(file.byteLength)
    expect(read.bytes.byteLength).toBe(1024 * 1024)
    expect(Buffer.from(read.bytes).equals(Buffer.from(file.subarray(1024 * 1024, 2 * 1024 * 1024)))).toBe(true)
    await expect(fs.pread('/Users/ada/a.png', 0, 1024 * 1024 + 1)).rejects.toMatchObject({ code: 'EINVAL' })

    expect(await fs.pwrite('/Users/ada/b.txt', 7, new Uint8Array([1, 2, 3, 255]))).toBe(4)
    expect(written).toEqual([{ offset: 7, bytes: [1, 2, 3, 255] }])

    expect(await fs.create('/Users/ada/c.txt', 0o644, true)).toEqual(STAT)
    expect((await fs.truncate('/Users/ada/c.txt', 0)).size).toBe(0)
    expect(await fs.utimes('/Users/ada/c.txt', 1, 2)).toEqual(STAT)
    expect(await fs.mkdir('/Users/ada/d', 0o755)).toEqual(STAT)
    const refused = await fs.unlink('/Users/ada/.ssh/id_ed25519').catch((e: unknown) => e)
    expect(refused).toMatchObject({ code: 'EACCES', refused: true })
    await fs.rmdir('/Users/ada/d')
    await fs.rename('/Users/ada/c.txt', '/Users/ada/e.txt')

    expect(computer.requests.map((r) => r.request)).toEqual([
      { op: 'fs.lstat', path: '/Users/ada/a.png' },
      { op: 'fs.lstat', path: '/Users/ada/missing' },
      { op: 'fs.readdir', path: '/Users/ada' },
      { op: 'fs.readlink', path: '/Users/ada/link' },
      { op: 'fs.pread', path: '/Users/ada/a.png', offset: 1024 * 1024, length: 1024 * 1024 },
      { op: 'fs.pwrite', path: '/Users/ada/b.txt', offset: 7 },
      { op: 'fs.create', path: '/Users/ada/c.txt', mode: 0o644, exclusive: true },
      { op: 'fs.truncate', path: '/Users/ada/c.txt', size: 0 },
      { op: 'fs.utimes', path: '/Users/ada/c.txt', atimeMs: 1, mtimeMs: 2 },
      { op: 'fs.mkdir', path: '/Users/ada/d', mode: 0o755 },
      { op: 'fs.unlink', path: '/Users/ada/.ssh/id_ed25519' },
      { op: 'fs.rmdir', path: '/Users/ada/d' },
      { op: 'fs.rename', from: '/Users/ada/c.txt', to: '/Users/ada/e.txt' },
    ])
    const ids = computer.requests.map((r) => r.id)
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(new Set(ids).size).toBe(ids.length)
  })

  test('a malformed result fails the request with EIO instead of reaching the mount', async () => {
    startDaemon()
    const computer = await linkComputer()
    computer.answer = () => ({ ok: true, result: { type: 'file', size: 'big' } })
    await expect(service.link.lstat('/Users/ada/a.png')).rejects.toMatchObject({ code: 'EIO' })
  })

  test('a clipboard image larger than a file frame arrives whole', async () => {
    startDaemon()
    const computer = await linkComputer()
    const png = new Uint8Array(COMPUTER_LINK_MAX_FRAME + 512 * 1024).map((_, i) => (i * 7) % 256)
    computer.answer = (request) => (request.op === 'clipboard.read' ? { ok: true, result: {}, bytes: png } : null)
    const { bytes } = await service.link.call({ op: 'clipboard.read', type: 'image/png' })
    expect(bytes.byteLength).toBe(png.byteLength)
    expect(Buffer.from(bytes).equals(Buffer.from(png))).toBe(true)
    expect(service.link.linked()).toBe(true)
  })

  test('at most 64 requests are in flight; the rest wait in order', async () => {
    startDaemon({ requestTimeoutMs: 5000 })
    const computer = await linkComputer()
    const all = Array.from({ length: 70 }, (_, i) => service.link.readlink(`/Users/ada/l${i}`))
    await Bun.sleep(50)
    expect(computer.requests.length).toBe(64)
    for (const { id, request } of [...computer.requests]) {
      computer.respond(id, { ok: true, result: { target: (request as { path: string }).path } })
    }
    await Bun.sleep(50)
    expect(computer.requests.length).toBe(70)
    for (const { id, request } of computer.requests.slice(64)) {
      computer.respond(id, { ok: true, result: { target: (request as { path: string }).path } })
    }
    expect(await Promise.all(all)).toEqual(Array.from({ length: 70 }, (_, i) => `/Users/ada/l${i}`))
  })

  test('a request the computer does not answer times out with ETIMEDOUT and is cancelled', async () => {
    startDaemon({ requestTimeoutMs: 200 })
    const computer = await linkComputer()
    const t0 = Date.now()
    await expect(service.link.lstat('/Users/ada/slow')).rejects.toMatchObject({ code: 'ETIMEDOUT' })
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190)
    await Bun.sleep(30)
    expect(computer.cancels).toEqual([computer.requests[0]!.id])
    // A late answer is dropped: the link stays up.
    computer.respond(computer.requests[0]!.id, { ok: true, result: { ...STAT } })
    await Bun.sleep(30)
    expect(service.link.linked()).toBe(true)
  })

  test('the daemon pings; a link silent past the dead limit closes and fails its requests with EIO', async () => {
    startDaemon({ pingMs: 40, deadAfterMs: 250, requestTimeoutMs: 5000 })
    const computer = await linkComputer()
    await Bun.sleep(150)
    expect(computer.pings.length).toBeGreaterThanOrEqual(2)
    expect(service.link.linked()).toBe(true)

    computer.pong = false
    const pending = service.link.lstat('/Users/ada/a.png')
    await expect(pending).rejects.toMatchObject({ code: 'EIO' })
    expect(service.link.linked()).toBe(false)
    await computer.closed
  })
})

describe('ready() and the link request', () => {
  test('linking: ready waits for the dial and resolves true; a linked computer answers true at once', async () => {
    startDaemon()
    await linkComputer()
    expect(posts.length).toBe(1)
    expect(await service.link.ready(0)).toBe(true)
    expect(posts.length).toBe(1)
  })

  test('unavailable: false, the reason is kept, and no new request for 30 s', async () => {
    startDaemon()
    expect(await service.link.ready(2000)).toBe(false)
    expect(posts.length).toBe(1)
    expect(service.reason()).toMatchObject({ reason: 'computer_offline', message: 'Your computer is offline.' })
    const t0 = Date.now()
    expect(await service.link.ready(2000)).toBe(false)
    expect(Date.now() - t0).toBeLessThan(50)
    expect(posts.length).toBe(1)
  })

  test('an API without the route (404): false, no new request for 10 min', async () => {
    startDaemon()
    apiAnswer = () => new Response('not found', { status: 404 })
    expect(await service.link.ready(2000)).toBe(false)
    expect(service.reason()?.reason).toBe('api_unsupported')
    expect(await service.link.ready(2000)).toBe(false)
    expect(posts.length).toBe(1)
  })

  test('a network failure backs off for 5 s', async () => {
    startDaemon()
    apiAnswer = () => new Response('bad gateway', { status: 502 })
    expect(await service.link.ready(2000)).toBe(false)
    expect(service.reason()?.reason).toBe('request_failed')
    expect(await service.link.ready(2000)).toBe(false)
    expect(posts.length).toBe(1)
  })

  test('a request in flight is not repeated: concurrent readies share it', async () => {
    startDaemon()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    apiAnswer = (ticket) => {
      void gate.then(async () => {
        const computer = new FakeComputer(daemon.port, ticket)
        await computer.opened
        computer.hello()
      })
      return Response.json({ status: 'linking', computer: { name: 'test-mac', os: 'macos' } })
    }
    const a = service.link.ready(3000)
    const b = service.link.ready(3000)
    await Bun.sleep(50)
    expect(posts.length).toBe(1)
    release()
    expect(await Promise.all([a, b])).toEqual([true, true])
  })
})

describe('GET /kortix/computer', () => {
  test('unlinked: the status, and a plain GET never asks for a link', async () => {
    startDaemon()
    expect(await getStatus()).toEqual({
      linked: false,
      computer: null,
      allows: { files: false, write: false, clipboard: false, open: false, notify: false },
      mount: { state: 'none' },
      mapped: [],
      unavailable: null,
      since: null,
    })
    await Bun.sleep(50)
    expect(posts.length).toBe(0)

    const unauth = await fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_STATUS_PATH}`)
    expect(unauth.status).toBe(401)
  })

  test('?link=1 asks for a link and answers at once; the unavailable reason shows next', async () => {
    startDaemon()
    expect((await getStatus('?link=1')).linked).toBe(false)
    await Bun.sleep(100)
    expect(posts.length).toBe(1)
    expect((await getStatus()).unavailable).toEqual({ reason: 'computer_offline', message: 'Your computer is offline.' })
  })

  test('linked with hello: the computer, what it allows, the mount and the mapped paths', async () => {
    const { startComputerLink } = await import('@/services/computer-link')
    startDaemon()
    started = startComputerLink(service)
    await started.started
    expect(mountCalls).toEqual([{ mountPoint: '/computer', uid: process.getuid!(), gid: process.getgid!() }])
    expect(mapCalls).toEqual([{ paths: ['/Users', '/var/folders', '/private/var/folders'], mountPoint: '/computer' }])
    // The daemon start also wrote the terminal shims and serves `kortixd local`.
    expect(existsSync(join(stateDir, 'local-bin', 'xclip'))).toBe(true)
    expect(existsSync(join(stateDir, 'computer-local.sock'))).toBe(true)

    await linkComputer({ readOnly: true, notify: false, mapPaths: ['/home/ada'], os: 'linux', home: '/home/ada' })
    await Bun.sleep(30)
    // The mount is not repeated; the computer's own paths are mapped on its hello.
    expect(mountCalls.length).toBe(1)
    expect(mapCalls.at(-1)).toEqual({ paths: ['/home/ada'], mountPoint: '/computer' })

    const status = await getStatus()
    expect(status).toMatchObject({
      linked: true,
      computer: { name: 'test-mac', os: 'linux', user: 'ada', home: '/home/ada' },
      allows: { files: true, write: false, clipboard: true, open: true, notify: false },
      mount: { state: 'mounted' },
      mapped: ['/Users', '/var/folders', '/private/var/folders', '/home/ada'],
      unavailable: null,
    })
    expect(Date.parse(status.since!)).toBeGreaterThan(Date.now() - 10_000)
  })

  test('a failed mount says why', async () => {
    const { startComputerLink } = await import('@/services/computer-link')
    mountAnswer = 'failed'
    startDaemon()
    started = startComputerLink(service)
    await started.started
    const status = await getStatus()
    expect(status.mount).toEqual({ state: 'failed', detail: 'fuse: /dev/fuse is not available' })
    expect(status.mapped).toEqual([])
    expect(mapCalls).toEqual([])
  })
})
