/**
 * Mounting a {@link ViewPlan}: one root shell script per change, run through
 * `sudo -n` (the daemon's user has passwordless sudo in the box). The view is
 * replaced whole: the old one is detached lazily, so a process that still
 * runs from it keeps its files, and the new one is mounted in its place.
 */
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { ViewPlan } from './plan'

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
const rootPrefix = () => (process.getuid?.() === 0 ? [] : ['sudo', '-n'])
const SCRIPT_TIMEOUT_MS = 30_000

/** The map layer's folder: named by its content, so a layer an old view still holds is never changed. */
export function mapLayerDir(view: string, map: ViewPlan['map']): string {
  const id = createHash('sha256').update(JSON.stringify(map)).digest('hex').slice(0, 16)
  return join(dirname(view), '.workspace-map', id)
}

/** The script that replaces the view at `view` with `plan`, or takes it down when `plan` is null. */
export function viewScript(view: string, plan: ViewPlan | null): string {
  const v = quote(view)
  const lines = ['set -u', `if mountpoint -q ${v}; then umount -R -l ${v} || exit 10; fi`]
  if (!plan) return lines.join('\n')
  const map = mapLayerDir(view, plan.map)
  const m = quote(map)
  const tmp = quote(`${map}.tmp`)
  const layer = [
    `rm -rf ${tmp}`,
    `mkdir -p ${tmp}`,
    ...plan.map.dirs.map((dir) => `mkdir -p ${quote(`${map}.tmp/${dir}`)}`),
    // An overlay whiteout: a character device 0/0 hides the name in every lower layer.
    ...plan.map.whiteouts.map((name) => `mknod ${quote(`${map}.tmp/${name}`)} c 0 0`),
    `mv ${tmp} ${m}`,
  ]
  lines.push(`if [ ! -d ${m} ]; then { ${layer.join(' && ')}; } || exit 11; fi`)
  const lowers = [plan.release, map, ...(plan.project ? [plan.project] : [])].join(':')
  lines.push(`mkdir -p ${v}`, `mount -t overlay overlay -o ${quote(`ro,lowerdir=${lowers}`)} ${v} || exit 12`)
  for (const b of plan.binds) {
    const target = quote(join(view, b.target))
    const source = quote(b.source)
    const ro = b.readOnly ? ` && mount -o remount,bind,ro ${target}` : ''
    lines.push(
      `if [ -d ${target} ] && [ -d ${source} ]; then mount --bind ${source} ${target}${ro} || echo ${quote(`skipped ${b.target}: the bind failed`)}; ` +
        `else echo ${quote(`skipped ${b.target}: no folder there`)}; fi`,
    )
  }
  return lines.join('\n')
}

/** Run {@link viewScript}. Answers what it printed (skipped binds) or why it failed. */
export async function applyViewScript(script: string): Promise<{ ok: true; notes: string[] } | { ok: false; reason: string }> {
  const proc = Bun.spawn([...rootPrefix(), 'bash', '-c', script], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => proc.kill(), SCRIPT_TIMEOUT_MS)
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    const notes = stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    if (proc.signalCode) return { ok: false, reason: `timed out after ${SCRIPT_TIMEOUT_MS / 1000} s` }
    if (code !== 0) return { ok: false, reason: `exit ${code}: ${stderr.trim().split('\n').at(-1) ?? ''}` }
    return { ok: true, notes }
  } finally {
    clearTimeout(timer)
  }
}

/** How the kernel writes a mount point in `/proc/self/mountinfo`: `\NNN` is one octal byte. */
function unescapeMountPoint(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
}

/** Mount points under `root` and their mount ids, from a `mountinfo` table. */
export function mountPointsUnder(mountinfo: string, root: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const line of mountinfo.split('\n')) {
    const fields = line.split(' ')
    if (fields.length < 5) continue
    const point = unescapeMountPoint(fields[4]!)
    if (point === root || point.startsWith(`${root}/`)) found.set(point, fields[0]!)
  }
  return found
}
