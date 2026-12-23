/**
 * The session tree's service (services/workspace-tree): when it syncs, what it
 * says about the tree, what it does with the Memory folder. The sync itself
 * is packages/shared/src/workspace-tree-fs.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { SessionTreeApiError } from '@kortix/shared/workspace-tree-client'
import type { SessionTreeSource } from '@kortix/shared/workspace-tree-fs'
import { startWorkspaceTree, treeRetryDelay, workspaceTreeNote, type WorkspaceTree } from '@/services/workspace-tree'
import { memoryBindScript, planMemoryBinds } from '@/services/workspace-tree/memory'

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`
const VIEW = 'a'.repeat(64)
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** One ustar file entry: what the API's archive holds. */
function tar(files: Record<string, string>): Buffer {
  const parts = Object.entries(files).flatMap(([path, text]) => {
    const body = Buffer.from(text)
    const header = Buffer.alloc(512)
    header.write(path, 0)
    header.write('0000644\0', 100)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('0', 156)
    header.write('ustar\x0000', 257)
    return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]
  })
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
}

const cleanups: Array<() => void> = []
afterEach(() => void cleanups.splice(0).forEach((run) => run()))
function box() {
  const dir = mkdtempSync(join(tmpdir(), 'tree-service-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function server(files: Record<string, string>) {
  const api = {
    version: 1,
    files,
    asks: 0,
    /** Answers of the next asks, before the tree. */
    refuse: [] as Array<Error | null>,
    source: {
      async ask(request) {
        api.asks += 1
        if (api.refuse.length) {
          const next = api.refuse.shift()!
          if (next) throw next
          return null
        }
        if (request.since === V(api.version)) return { status: 'current', version: V(api.version), view: VIEW }
        return { status: 'full', version: V(api.version), view: VIEW, complete: true, archive: '/v1/a', files: Object.entries(api.files).map(([path, text]) => [path, '100644', sha(text), text.length]) }
      },
      async archive() {
        return (async function* () {
          yield tar(api.files)
        })()
      },
    } as SessionTreeSource,
  }
  return api
}
function start(dir: string, source: SessionTreeSource, sessionId = 's1'): WorkspaceTree {
  const tree = startWorkspaceTree({ dir, workspaceId: 'w1', sessionId, source, minRefreshMs: 0, retryDelay: () => 1, memory: null })
  cleanups.push(() => tree.stop())
  return tree
}
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5)
  expect(check()).toBe(true)
}

describe('the sync loop', () => {
  test('lays the tree out in the background, and a new turn brings a save in', async () => {
    const [dir, api] = [box(), server({ 'README.md': 'one', 'apps/a/x.ts': 'x' })]
    const tree = start(dir, api.source)
    await tree.settled
    expect([tree.status(), readFileSync(join(dir, 'README.md'), 'utf8')]).toEqual(['on', 'one'])
    Object.assign(api, { version: 2, files: { 'README.md': 'two' } })
    tree.refresh()
    await until(() => readFileSync(join(dir, 'README.md'), 'utf8') === 'two')
    await until(() => !existsSync(join(dir, 'apps')))
  })

  test('a build that takes a while and a failed call are asked again; `settled` waits for the tree', async () => {
    const [dir, api] = [box(), server({ 'a.txt': 'a' })]
    api.refuse = [new SessionTreeApiError('busy', 503, 'config_tree_building', 1), new Error('network'), new SessionTreeApiError('oops', 500)]
    const tree = start(dir, api.source)
    await tree.settled
    expect([api.asks, existsSync(join(dir, 'a.txt'))]).toEqual([4, true])
  })

  test('too large, or no tree for the session: said, and not asked again', async () => {
    for (const [refusal, status] of [[new SessionTreeApiError('big', 413, 'config_tree_too_large'), 'too_large'], [null, 'none']] as const) {
      const [dir, api] = [box(), server({ 'a.txt': 'a' })]
      api.refuse = [refusal]
      const tree = start(dir, api.source)
      await tree.settled
      tree.refresh()
      await Bun.sleep(20)
      expect([tree.status(), api.asks, existsSync(join(dir, 'a.txt'))]).toEqual([status, 1, false])
    }
  })

  test('a git clone the agent declared at the same place is left alone', async () => {
    const [dir, api] = [box(), server({ 'a.txt': 'a' })]
    mkdirSync(join(dir, '.git'))
    const tree = start(dir, api.source)
    await tree.settled
    expect([tree.status(), api.asks]).toEqual(['none', 0])
  })

  test("another session's copy is taken away before `prepared`, without the API", async () => {
    const [dir, api] = [box(), server({ 'secret.txt': 's', 'edited.txt': 'e' })]
    const first = start(dir, api.source)
    await first.settled
    first.stop()
    writeFileSync(join(dir, 'edited.txt'), 'mine')
    api.refuse = Array(50).fill(new Error('down'))
    const tree = start(dir, api.source, 's2')
    await tree.prepared
    expect([existsSync(join(dir, 'secret.txt')), readFileSync(join(dir, 'edited.txt'), 'utf8')]).toEqual([false, 'mine'])
  })

  test('the unsaved edits, and none without a tree', async () => {
    const [dir, api] = [box(), server({ 'a.txt': 'a', 'b.txt': 'b' })]
    const tree = start(dir, api.source)
    await tree.settled
    expect(await tree.unsaved()).toEqual([])
    writeFileSync(join(dir, 'a.txt'), 'edited')
    writeFileSync(join(dir, 'new.txt'), 'n')
    rmSync(join(dir, 'b.txt'))
    expect((await tree.unsaved()).map(({ path, key }) => [path, key === 'gone'])).toEqual([['a.txt', false], ['b.txt', true], ['new.txt', false]])
    // `chmod` after the agent was told: another change, told again.
    const told = (await tree.unsaved())[0]!.key
    chmodSync(join(dir, 'a.txt'), 0o755)
    expect((await tree.unsaved())[0]!.key).not.toBe(told)
    expect(await start(box(), { ...api.source, ask: async () => null }).unsaved()).toEqual([])
  })
})

test('retries: as long as the API says, else longer each time, and at last only on a new turn', () => {
  expect(treeRetryDelay(new SessionTreeApiError('', 503, null, 3000), 1)).toBe(3000)
  expect([1, 2, 3, 10].map((n) => treeRetryDelay(new Error('x'), n))).toEqual([2000, 4000, 8000, 60_000])
  expect(treeRetryDelay(new Error('x'), 30)).toBeNull()
})

describe('the note', () => {
  test('with a tree: where, how to save, that nothing saves by itself; without one: nothing', () => {
    const note = workspaceTreeNote('on', '/workspace')!
    for (const part of ['`/workspace`', '`kortix config push -m "<what and why>"`', '`kortix config status`', 'Nothing is saved by itself']) expect(note).toContain(part)
    expect(note).not.toContain('/drives/project')
    expect(workspaceTreeNote('too_large', '/workspace')).toContain('too many')
    expect(workspaceTreeNote('none', '/workspace')).toBeNull()
  })
})

describe('memory', () => {
  const m = (mount_path: string, folder: string, read_only = false) => ({ mount_path, folder, read_only })
  const plan = (...mounts: ReturnType<typeof m>[]) => planMemoryBinds({ version: 1, mounts, hide: [] }, new Set(mounts.map((x) => x.mount_path)))

  test('the /Memory mount, with a folder inside it that is its own mount', () => {
    expect(plan(m('/drives/me', '/Users/ana'), m('/drives/team', '/Memory/team'), m('/drives/memory', '/Memory', true))).toEqual([
      { source: '/drives/memory', target: 'memory', readOnly: true },
      { source: '/drives/team', target: 'memory/team', readOnly: false },
    ])
  })
  test('/Project/Memory while there is no /Memory, then the Memory folder of a /Project mount', () => {
    expect(plan(m('/drives/memory', '/Project/Memory'))).toEqual([{ source: '/drives/memory', target: 'memory', readOnly: false }])
    expect(plan(m('/drives/memory', '/Project/Memory'), m('/drives/m2', '/Memory'))).toEqual([{ source: '/drives/m2', target: 'memory', readOnly: false }])
    expect(plan(m('/drives/project', '/Project', true))).toEqual([{ source: '/drives/project/Memory', target: 'memory', readOnly: true }])
  })
  test('a folder that is listed but no longer mounted, and a path that is not plain, bind nothing', () => {
    expect(planMemoryBinds({ version: 1, mounts: [m('/drives/memory', '/Memory')], hide: [] }, new Set())).toEqual([])
    expect(plan(m('/drives/x', '/Memory/../etc'))).toEqual([])
    expect(planMemoryBinds(null, new Set())).toEqual([])
  })
  test('the script takes the old binds down first, then binds parents before children', () => {
    const script = memoryBindScript(
      '/workspace',
      [{ source: '/drives/memory', target: 'memory', readOnly: true }, { source: "/drives/o'k", target: 'memory/team', readOnly: false }],
      ['/workspace/memory', '/workspace/memory/old team'],
    )
    const at = [
      "umount -l '/workspace/memory/old team'",
      "umount -l '/workspace/memory' ",
      "mount --bind '/drives/memory' '/workspace/memory' && mount -o remount,bind,ro '/workspace/memory'",
      `mount --bind '/drives/o'\\''k' '/workspace/memory/team'`,
    ].map((part) => script.indexOf(part))
    expect(at.every((x) => x >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    expect(memoryBindScript('/workspace', [], ['/workspace/memory'])).not.toContain('mount --bind')
  })
})
