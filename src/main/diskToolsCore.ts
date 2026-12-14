// Disk clean-up's tool and system clean-ups (no Electron): finds each developer tool, asks it how much it keeps,
// shows what its own clean-up command would remove, and runs that command only after the owner's preview and
// confirm, measuring the drive's free space before and after. The words and rules are in src/shared/diskTools.ts;
// decisions in docs/disk-cleanup.md, "Tools and the Mac (14 Nov 2026)".
//
// Safety:
//   - Every program runs through execFile with an argument array: never a shell, never a string. On Windows a tool
//     that is only a `.cmd` script runs as `node <its script>` when that script can be found, else it is reported as
//     there but not runnable, and nothing of it is cleaned.
//   - The commands are fixed here per kind (RUNNABLE); a run names a preview, never a command.
//   - A run needs `confirmed === true` and a preview of this look made in the last TOOL_PREVIEW_FRESH_MS; just before
//     it runs the tool is found again (and Docker asked again), so a tool that went away or stopped runs nothing.
//   - Docker volumes, Time Machine's snapshots, Xcode's archives and folders and the Mac's caches have no run at all.
//   - No admin rights, no sudo, nothing in the background: only the owner's confirm runs anything.
//   - Each run is written down before it starts (the data folder's list of what was removed, how: 'tool'), and its
//     measured free space after it ends (diskRemovedCore.ts noteSpace).
//   - A tool that isn't there: its folder goes the ordinary way (diskScanCore.ts deleteItems, with every check that
//     has) only when it is inside the folders Disk clean-up may clean; otherwise it is listed only.
//
// Everything outside is passed in (ToolsDeps), so the Mac's paths and the tools' output are tried on any machine with
// fakes (tests/diskTools.test.mjs).

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import nodePath from 'node:path'
import {
  PREVIEW_LINES,
  TOOL_PREVIEW_FRESH_MS,
  TOOL_TASKS,
  commandText,
  firstPath,
  missingWhy,
  parseBrewDryRun,
  parseDockerDf,
  parseDockerLines,
  parseSimctlUnavailable,
  parseTmSnapshots,
  rankTools,
  yarnClassic,
  type SpaceDelta,
  type ToolId,
  type ToolLook,
  type ToolPreview,
  type ToolRunAnswer,
  type ToolState,
  type ToolTask,
  type ToolTaskId
} from '../shared/diskTools'
import type { DeleteResult } from '../shared/diskRetention'
import { containRefusal, type PathApi } from './diskContainCore'
import { noteNotRemoved, noteRemoving, noteSpace, type RemovalNotes } from './diskRemovedCore'

export interface ExecResult {
  code: number | null // the exit code (null: it was stopped, timed out or couldn't start)
  stdout: string
  stderr: string
  missing?: boolean // the program isn't there (ENOENT)
}
export type ToolExec = (file: string, args: readonly string[], o: { timeoutMs: number; env?: Record<string, string> }) => Promise<ExecResult>

// How a tool is started: its program and what goes before the tool's own arguments (`node npm-cli.js` on Windows).
export type Resolved = { state: 'found'; file: string; pre: string[]; dir: string } | { state: 'missing' } | { state: 'unrunnable'; file: string }

export interface ToolsDeps {
  platform: string // process.platform
  home: string
  env: Record<string, string | undefined>
  path?: PathApi // path.posix for a faked Mac (default: this system's)
  exec?: ToolExec
  exists?: (p: string) => boolean
  readFile?: (p: string) => string
  // A folder's size (`partial`: only part of it could be sized). Null: it isn't there.
  size?: (p: string) => Promise<{ bytes: number; files: number; partial?: boolean } | null>
  // The free space of the drive a path is on, and the drive's name.
  space?: (p: string) => { total: number; free: number } | null
  volumeName?: (p: string) => string
  // The folders Disk clean-up may clean (diskContainCore.ts allowedRoots): a missing tool's folder may go only there.
  allowed?: () => string[]
  // The ordinary delete (diskScanCore.ts deleteItems) for that one case.
  deletePath?: (root: string, id: string, o: { allowed: string[]; notes: RemovalNotes }) => Promise<DeleteResult>
  removedFile?: string // where runs are written down (the data folder's disk-removed.jsonl)
  now?: () => number
  log?: (line: string) => void
}

// What can be run, and the only commands that ever run for it (the tool's name is replaced by its program).
export const RUNNABLE: Partial<Record<ToolTaskId, { tool: ToolId; args: string[] }>> = {
  'npm-cache': { tool: 'npm', args: ['cache', 'clean', '--force'] },
  'pnpm-store': { tool: 'pnpm', args: ['store', 'prune'] },
  'yarn-cache': { tool: 'yarn', args: ['cache', 'clean'] },
  'docker-build-cache': { tool: 'docker', args: ['builder', 'prune', '-f'] },
  'docker-dangling-images': { tool: 'docker', args: ['image', 'prune', '-f'] },
  'docker-stopped-containers': { tool: 'docker', args: ['container', 'prune', '-f'] },
  'brew-cleanup': { tool: 'brew', args: ['cleanup'] },
  'xcode-unavailable-simulators': { tool: 'xcrun', args: ['simctl', 'delete', 'unavailable'] }
}
// Never run, whatever asks: what may hold data that can't be made again, and what is shown with advice only.
export const NEVER_RUN: readonly ToolTaskId[] = ['docker-volumes', 'time-machine-snapshots', 'xcode-archives', 'xcode-derived-data', 'xcode-simulator-caches', 'mac-user-caches']

const LOOK_MS = 20_000 // one question to a tool
const RUN_MS = 15 * 60_000 // one clean-up

// ---- Finding a tool, without a shell ----

const PROGRAM: Record<ToolId, string> = { npm: 'npm', pnpm: 'pnpm', yarn: 'yarn', docker: 'docker', brew: 'brew', xcrun: 'xcrun', tmutil: 'tmutil' }

// Where a tool may be besides PATH: an app started from the Finder or the Start menu has a short PATH.
function extraDirs(platform: string, home: string, env: Record<string, string | undefined>, P: PathApi): string[] {
  if (platform === 'darwin') return ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/usr/sbin', P.join(home, '.volta', 'bin'), '/Applications/Docker.app/Contents/Resources/bin']
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files'
    return [P.join(pf, 'nodejs'), P.join(pf, 'Docker', 'Docker', 'resources', 'bin'), ...(env.APPDATA ? [P.join(env.APPDATA, 'npm')] : []), ...(env.LOCALAPPDATA ? [P.join(env.LOCALAPPDATA, 'pnpm')] : [])]
  }
  return ['/usr/local/bin', '/usr/bin', P.join(home, '.local', 'bin')]
}

// A Windows `.cmd` shim's script: npm's own (npm-cli.js beside it) or the npm-made shim of a global package
// (`"%dp0%\node_modules\pnpm\bin\pnpm.cjs" %*`). Null: not one of those.
export function shimScript(cmdFile: string, text: string, P: PathApi, exists: (p: string) => boolean): string | null {
  const dir = P.dirname(cmdFile)
  if (/^npm\.cmd$/i.test(P.basename(cmdFile))) {
    const own = P.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (exists(own)) return own
  }
  const m = /"%~?dp0%?\\([^"%]+\.(?:c|m)?js)"/i.exec(text)
  if (!m) return null
  const script = P.join(dir, ...m[1].split(/[\\/]+/))
  return exists(script) ? script : null
}

export function resolveTool(tool: ToolId, d: Pick<ToolsDeps, 'platform' | 'home' | 'env' | 'path' | 'exists' | 'readFile'>): Resolved {
  const P = d.path ?? nodePath
  const exists = d.exists ?? ((p: string) => fs.existsSync(p))
  const readFile = d.readFile ?? ((p: string) => fs.readFileSync(p, 'utf8'))
  const win = d.platform === 'win32'
  const pathVar = d.env.PATH ?? d.env.Path ?? ''
  const dirs = [...String(pathVar).split(win ? ';' : ':').filter(Boolean), ...extraDirs(d.platform, d.home, d.env, P)]
  const name = PROGRAM[tool]
  let unrunnable: string | null = null
  for (const dir of dirs) {
    if (win) {
      const exe = P.join(dir, `${name}.exe`)
      if (exists(exe)) return { state: 'found', file: exe, pre: [], dir }
      const cmd = P.join(dir, `${name}.cmd`)
      if (!exists(cmd)) continue
      let text = ''
      try {
        text = readFile(cmd)
      } catch {
        // Unreadable: not runnable.
      }
      const script = shimScript(cmd, text, P, exists)
      const node = script ? [dir, ...dirs].map((x) => P.join(x, 'node.exe')).find(exists) : undefined
      if (script && node) return { state: 'found', file: node, pre: [script], dir }
      unrunnable ??= cmd
    } else {
      const f = P.join(dir, name)
      if (exists(f)) return { state: 'found', file: f, pre: [], dir }
    }
  }
  return unrunnable ? { state: 'unrunnable', file: unrunnable } : { state: 'missing' }
}

// ---- The real outside world ----

const realExec: ToolExec = (file, args, o) =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: o.timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', ...(o.env ? { env: o.env } : {}) }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null
      const code = !e ? 0 : typeof e.code === 'number' ? e.code : null
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ...(e?.code === 'ENOENT' ? { missing: true } : {}) })
    })
  })

// The environment a tool runs in: this one, without what would change its behaviour (NODE_ENV=production, Electron
// as node), and with the tool's own folder first on PATH (npm and pnpm start `node` by name on the Mac).
function toolEnv(env: Record<string, string | undefined>, dir: string, platform: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v
  delete out.NODE_ENV
  delete out.ELECTRON_RUN_AS_NODE
  const key = platform === 'win32' ? (Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'Path') : 'PATH'
  out[key] = [dir, out[key]].filter(Boolean).join(platform === 'win32' ? ';' : ':')
  return out
}

// ---- The look, the preview and the run ----

export interface DiskTools {
  look(): Promise<ToolLook>
  last(): ToolLook | null
  preview(taskId: string): Promise<{ ok: true; preview: ToolPreview } | { ok: false; reason: string }>
  run(previewId: string, confirmed: unknown): Promise<ToolRunAnswer>
}

export function createDiskTools(d: ToolsDeps): DiskTools {
  const P = d.path ?? nodePath
  const exec = d.exec ?? realExec
  const exists = d.exists ?? ((p: string) => fs.existsSync(p))
  const now = d.now ?? Date.now
  const mac = d.platform === 'darwin'
  const home = d.home
  const size = d.size ?? (async () => null)
  let lastLook: ToolLook | null = null
  const previews = new Map<string, ToolPreview & { file?: string; pre?: string[]; dir?: string; root?: string; rel?: string; path?: string }>()
  let running = false
  let seq = 0

  const find = (tool: ToolId): Resolved => resolveTool(tool, d)
  const ask = async (r: Resolved, args: string[], timeoutMs = LOOK_MS): Promise<ExecResult> => {
    if (r.state !== 'found') return { code: null, stdout: '', stderr: '', missing: true }
    try {
      return await exec(r.file, [...r.pre, ...args], { timeoutMs, env: toolEnv(d.env, r.dir, d.platform) })
    } catch (e) {
      return { code: null, stdout: '', stderr: String((e as Error)?.message ?? e) }
    }
  }
  const allowedRoots = (): string[] => {
    try {
      return d.allowed?.() ?? []
    } catch {
      return []
    }
  }
  // The allowed folder a missing tool's folder is inside, or null (then it is listed only).
  const allowedRootOf = (abs: string): string | null => {
    const roots = allowedRoots()
    if (!roots.length) return null
    const contain = { path: P, ...(d.path ? { realpath: (p: string) => p } : {}) }
    if (containRefusal(abs, roots, contain)) return null
    return roots.find((r) => !containRefusal(abs, [r], contain)) ?? null
  }

  const base = (id: ToolTaskId, extra: Partial<ToolTask>): ToolTask => {
    const t = TOOL_TASKS[id]
    return { id, label: t.label, hint: t.hint, risk: t.risk, platform: t.platform, why: t.why, bytes: 0, sizeKnown: false, how: 'advice', ...(t.tool ? { tool: t.tool } : {}), ...(t.command ? { command: [...t.command] } : {}), ...extra }
  }
  const sized = async (p: string): Promise<{ bytes: number; files: number; partial?: boolean } | null> => {
    if (!exists(p)) return null
    try {
      return await size(p)
    } catch {
      return null
    }
  }

  // A tool's cache folder: asked of the tool when it is there, else its usual place. A missing tool's folder is
  // listed (or, inside the allowed folders, offered the ordinary way); a missing tool with no folder adds nothing.
  async function cacheTask(id: ToolTaskId, tool: ToolId, r: Resolved, askArgs: string[] | null, fallback: string | null, sub?: string): Promise<ToolTask | null> {
    if (r.state === 'found' && askArgs) {
      const res = await ask(r, askArgs)
      const dir = res.code === 0 ? firstPath(res.stdout) : null
      if (!dir) return null
      const target = sub && exists(P.join(dir, sub)) ? P.join(dir, sub) : dir
      const s = await sized(target)
      if (!s || s.bytes <= 0) return null
      return base(id, { path: target, bytes: s.bytes, sizeKnown: true, ...(s.partial ? { partial: true } : {}), count: s.files, how: 'tool', toolState: 'found' })
    }
    if (!fallback) return null
    const s = await sized(fallback)
    if (!s || s.bytes <= 0) return null
    const state: ToolState = r.state === 'unrunnable' ? 'unrunnable' : 'missing'
    const root = allowedRootOf(fallback)
    const task = base(id, { path: fallback, bytes: s.bytes, sizeKnown: true, ...(s.partial ? { partial: true } : {}), count: s.files, how: root ? 'path' : 'none', toolState: state, why: missingWhy(tool, state, root ? 'path' : 'none') })
    // (Its tool's command can't run: the ordinary delete of that folder, or nothing.)
    if (root) task.command = ['delete', fallback]
    else delete task.command
    return task
  }

  const usualCache = (tool: 'npm' | 'pnpm' | 'yarn' | 'brew'): string | null => {
    const local = d.env.LOCALAPPDATA
    if (tool === 'npm') return d.platform === 'win32' ? (local ? P.join(local, 'npm-cache') : null) : P.join(home, '.npm')
    if (tool === 'pnpm') return d.platform === 'win32' ? (local ? P.join(local, 'pnpm', 'store') : null) : mac ? P.join(home, 'Library', 'pnpm', 'store') : P.join(home, '.local', 'share', 'pnpm', 'store')
    if (tool === 'yarn') return d.platform === 'win32' ? (local ? P.join(local, 'Yarn', 'Cache') : null) : mac ? P.join(home, 'Library', 'Caches', 'Yarn') : P.join(home, '.cache', 'yarn')
    return mac ? P.join(home, 'Library', 'Caches', 'Homebrew') : null
  }

  async function dockerTasks(r: Resolved): Promise<{ state: ToolState; tasks: ToolTask[] }> {
    if (r.state !== 'found') return { state: r.state, tasks: [] }
    const df = await ask(r, ['system', 'df', '--format', '{{json .}}'])
    if (df.code !== 0) return { state: 'stopped', tasks: [] }
    const rows = parseDockerDf(df.stdout)
    const row = (t: string) => rows.find((x) => x.type === t)
    const tasks: ToolTask[] = []
    const cache = row('build-cache')
    if (cache && cache.reclaimable > 0) tasks.push(base('docker-build-cache', { bytes: cache.reclaimable, sizeKnown: true, count: cache.total, how: 'tool', toolState: 'found' }))
    const images = parseDockerLines((await ask(r, ['images', '--filter', 'dangling=true', '--format', '{{json .}}'])).stdout, 'image')
    if (images.length) tasks.push(base('docker-dangling-images', { bytes: images.reduce((n, x) => n + x.bytes, 0), sizeKnown: images.some((x) => x.bytes > 0), count: images.length, how: 'tool', toolState: 'found' }))
    const stopped = parseDockerLines((await ask(r, ['ps', '-a', '-s', '--filter', 'status=exited', '--filter', 'status=created', '--filter', 'status=dead', '--format', '{{json .}}'])).stdout, 'container')
    if (stopped.length) tasks.push(base('docker-stopped-containers', { bytes: stopped.reduce((n, x) => n + x.bytes, 0), sizeKnown: stopped.some((x) => x.bytes > 0), count: stopped.length, how: 'tool', toolState: 'found' }))
    const vols = row('volumes')
    // (Volumes: always Keep, and no way to remove them here: DOCKER_VOLUME_WHY.)
    if (vols && (vols.total > 0 || vols.size > 0)) tasks.push(base('docker-volumes', { bytes: vols.size, sizeKnown: true, count: vols.total, how: 'none', toolState: 'found' }))
    return { state: 'found', tasks }
  }

  async function macTasks(brew: ToolTask | null, yarn: ToolTask | null): Promise<{ tasks: ToolTask[]; tools: ToolLook['tools'] }> {
    const tasks: ToolTask[] = []
    const tools: ToolLook['tools'] = []
    const dev = P.join(home, 'Library', 'Developer')
    const folder = async (id: ToolTaskId, p: string, minus = 0, note?: string) => {
      const s = await sized(p)
      if (!s || s.bytes - minus <= 0) return
      tasks.push(base(id, { path: p, bytes: Math.max(0, s.bytes - minus), sizeKnown: true, ...(s.partial ? { partial: true } : {}), count: s.files, how: 'advice', ...(note ? { why: `${TOOL_TASKS[id].why} ${note}` } : {}) }))
    }
    await folder('xcode-derived-data', P.join(dev, 'Xcode', 'DerivedData'))
    await folder('xcode-archives', P.join(dev, 'Xcode', 'Archives'))
    await folder('xcode-simulator-caches', P.join(dev, 'CoreSimulator', 'Caches'))
    // (Homebrew's and Yarn's caches are inside Library/Caches on a Mac: counted once, as their own lines.)
    const caches = P.join(home, 'Library', 'Caches')
    const inCaches = [brew, yarn].filter((t): t is ToolTask => !!t?.path && t.path.startsWith(`${caches}/`))
    await folder('mac-user-caches', caches, inCaches.reduce((n, t) => n + t.bytes, 0), inCaches.length ? `(Not counting ${inCaches.map((t) => t.label).join(' and ')}, listed on their own.)` : undefined)

    const xcrun = find('xcrun')
    if (xcrun.state === 'found') {
      const res = await ask(xcrun, ['simctl', 'list', 'devices', 'unavailable', '-j'])
      const sims = res.code === 0 ? parseSimctlUnavailable(res.stdout) : null
      tools.push({ id: 'xcrun', state: sims ? 'found' : 'missing' })
      if (sims?.length) {
        let bytes = 0
        let known = false
        for (const s of sims) {
          const z = await sized(P.join(dev, 'CoreSimulator', 'Devices', s.udid))
          if (z) {
            bytes += z.bytes
            known = true
          }
        }
        tasks.push(base('xcode-unavailable-simulators', { bytes, sizeKnown: known, count: sims.length, how: 'tool', toolState: 'found', path: P.join(dev, 'CoreSimulator', 'Devices') }))
      }
    } else tools.push({ id: 'xcrun', state: xcrun.state })

    const tm = find('tmutil')
    if (tm.state === 'found') {
      const res = await ask(tm, ['listlocalsnapshots', '/'])
      const dates = res.code === 0 ? parseTmSnapshots(res.stdout) : []
      tools.push({ id: 'tmutil', state: 'found' })
      // (macOS doesn't say how big each snapshot is without admin rights: shown with their dates, size not known.)
      if (dates.length) tasks.push(base('time-machine-snapshots', { count: dates.length, sizeKnown: false, how: 'advice', details: dates.slice(0, PREVIEW_LINES) }))
    } else tools.push({ id: 'tmutil', state: tm.state })
    return { tasks, tools }
  }

  const api: DiskTools = {
    async look(): Promise<ToolLook> {
      const started = now()
      const tasks: ToolTask[] = []
      const tools: ToolLook['tools'] = []
      const npm = find('npm')
      tools.push({ id: 'npm', state: npm.state })
      const npmTask = await cacheTask('npm-cache', 'npm', npm, ['config', 'get', 'cache'], usualCache('npm'), '_cacache')
      if (npmTask) tasks.push(npmTask)
      const pnpm = find('pnpm')
      tools.push({ id: 'pnpm', state: pnpm.state })
      const pnpmTask = await cacheTask('pnpm-store', 'pnpm', pnpm, ['store', 'path'], usualCache('pnpm'))
      if (pnpmTask) tasks.push(pnpmTask)
      const yarn = find('yarn')
      let yarnTask: ToolTask | null = null
      if (yarn.state === 'found') {
        const v = (await ask(yarn, ['--version'])).stdout.trim()
        tools.push({ id: 'yarn', state: 'found', ...(v ? { version: v } : {}) })
        // (Yarn 2 and later keep a cache inside each project: nothing shared to clean here.)
        if (yarnClassic(v)) yarnTask = await cacheTask('yarn-cache', 'yarn', yarn, ['cache', 'dir'], null)
      } else {
        tools.push({ id: 'yarn', state: yarn.state })
        yarnTask = await cacheTask('yarn-cache', 'yarn', yarn, null, usualCache('yarn'))
      }
      if (yarnTask) tasks.push(yarnTask)
      const docker = await dockerTasks(find('docker'))
      tools.push({ id: 'docker', state: docker.state })
      tasks.push(...docker.tasks)
      if (mac) {
        const brew = find('brew')
        tools.push({ id: 'brew', state: brew.state })
        const brewTask = await cacheTask('brew-cleanup', 'brew', brew, ['--cache'], usualCache('brew'))
        if (brewTask) tasks.push(brewTask)
        const m = await macTasks(brewTask, yarnTask)
        tasks.push(...m.tasks)
        tools.push(...m.tools)
      }
      lastLook = { at: now(), platform: d.platform, tasks: rankTools(tasks), tools, ms: now() - started }
      previews.clear()
      return lastLook
    },

    last: () => lastLook,

    async preview(taskId: string) {
      const id = String(taskId) as ToolTaskId
      const task = lastLook?.tasks.find((t) => t.id === id)
      if (!task) return { ok: false, reason: 'That isn’t in the list any more: check again.' }
      if (NEVER_RUN.includes(id) || (task.how !== 'tool' && task.how !== 'path')) return { ok: false, reason: `Evani.App doesn’t clean this: ${task.why}` }
      const at = now()
      const pid = `tool-${at.toString(36)}-${(seq++).toString(36)}`
      if (task.how === 'path') {
        if (!task.path) return { ok: false, reason: 'Its folder isn’t known: check again.' }
        const root = allowedRootOf(task.path)
        if (!root) return { ok: false, reason: 'Its folder is outside the folders Disk clean-up may clean: listed only.' }
        const s = await sized(task.path)
        const p: ToolPreview = { id: pid, taskId: id, at, how: 'path', command: ['delete', task.path], lines: [`The whole folder ${task.path}`, `${(s?.files ?? 0).toLocaleString('en-GB')} files`], more: 0, bytes: s?.bytes ?? 0, sizeKnown: !!s }
        previews.set(pid, { ...p, root, rel: P.relative(root, task.path).split(P.sep).join('/'), path: task.path })
        return { ok: true, preview: p }
      }
      const spec = RUNNABLE[id]
      if (!spec) return { ok: false, reason: 'Evani.App has no clean-up for this.' }
      const r = find(spec.tool)
      if (r.state !== 'found') return { ok: false, reason: missingWhy(spec.tool, r.state, 'none') }
      let lines: string[] = []
      let bytes = task.bytes
      let sizeKnown = task.sizeKnown
      let note: string | undefined
      if (id === 'npm-cache' || id === 'yarn-cache' || id === 'pnpm-store') {
        const s = task.path ? await sized(task.path) : null
        if (!s) return { ok: false, reason: 'Its folder isn’t there any more: check again.' }
        bytes = s.bytes
        lines = [`Everything in ${task.path}`, `${s.files.toLocaleString('en-GB')} files`]
        if (id === 'pnpm-store') {
          lines = [`From ${task.path}: the packages no project on this computer uses any more`]
          sizeKnown = false
          note = 'pnpm says how much it removed only once it has run; at most the size of its store.'
        }
      } else if (id === 'brew-cleanup') {
        // A dry run: `-n` removes nothing, it lists what would go.
        const res = await ask(r, ['cleanup', '-n'], 120_000)
        if (res.code !== 0) return { ok: false, reason: `Homebrew couldn’t list what it would remove: ${(res.stderr || res.stdout).trim().slice(0, 200) || 'no reason given'}` }
        const dry = parseBrewDryRun(res.stdout)
        lines = dry.lines
        bytes = dry.bytes
        sizeKnown = dry.sizeKnown
      } else if (id === 'xcode-unavailable-simulators') {
        const res = await ask(r, ['simctl', 'list', 'devices', 'unavailable', '-j'])
        const sims = res.code === 0 ? parseSimctlUnavailable(res.stdout) : null
        if (!sims) return { ok: false, reason: 'Xcode couldn’t list its simulators.' }
        lines = sims.map((s) => `${s.name} (${s.runtime})`)
      } else {
        const df = await ask(r, ['system', 'df', '--format', '{{json .}}'])
        if (df.code !== 0) return { ok: false, reason: missingWhy('docker', 'stopped', 'none') }
        note = 'Docker keeps its own disk file at the same size until it tidies it, so the free space measured afterwards may change less than this.'
        if (id === 'docker-build-cache') {
          const c = parseDockerDf(df.stdout).find((x) => x.type === 'build-cache')
          bytes = c?.reclaimable ?? 0
          sizeKnown = !!c
          lines = [`Build cache no image uses any more (of ${c?.total ?? 0} cache entries in all)`]
        } else if (id === 'docker-dangling-images') {
          const rows = parseDockerLines((await ask(r, ['images', '--filter', 'dangling=true', '--format', '{{json .}}'])).stdout, 'image')
          lines = rows.map((x) => x.line)
          bytes = rows.reduce((n, x) => n + x.bytes, 0)
        } else {
          const rows = parseDockerLines((await ask(r, ['ps', '-a', '-s', '--filter', 'status=exited', '--filter', 'status=created', '--filter', 'status=dead', '--format', '{{json .}}'])).stdout, 'container')
          lines = rows.map((x) => x.line)
          bytes = rows.reduce((n, x) => n + x.bytes, 0)
          note = `Each of these goes with the files it changed inside it. ${note}`
        }
        if (!lines.length && id !== 'docker-build-cache') return { ok: false, reason: 'There is nothing of this left: check again.' }
      }
      const p: ToolPreview = { id: pid, taskId: id, at, how: 'tool', command: [spec.tool, ...spec.args], lines: lines.slice(0, PREVIEW_LINES), more: Math.max(0, lines.length - PREVIEW_LINES), bytes, sizeKnown, ...(note ? { note } : {}) }
      previews.set(pid, { ...p, ...(task.path ? { path: task.path } : {}) })
      return { ok: true, preview: p }
    },

    async run(previewId: string, confirmed: unknown): Promise<ToolRunAnswer> {
      if (confirmed !== true) return { ok: false, reason: 'Nothing was run: it needs your confirmation first.' }
      const p = previews.get(String(previewId))
      if (!p) return { ok: false, reason: 'Nothing was run: that preview is from an earlier look. Preview it again.' }
      if (now() - p.at > TOOL_PREVIEW_FRESH_MS) {
        previews.delete(p.id)
        return { ok: false, reason: 'Nothing was run: the preview is more than 10 minutes old. Preview it again.' }
      }
      if (NEVER_RUN.includes(p.taskId)) return { ok: false, reason: 'Nothing was run: Evani.App never removes this.' }
      if (running) return { ok: false, reason: 'Another clean-up is running: wait for it to finish.' }
      running = true
      previews.delete(p.id) // (a preview runs once)
      try {
        const label = TOOL_TASKS[p.taskId].label
        const where = p.path ?? home
        const measure = (): number | null => {
          try {
            return d.space?.(where)?.free ?? null
          } catch {
            return null
          }
        }
        const volume = d.volumeName?.(where) ?? P.parse(where).root
        const place = d.removedFile ? { file: d.removedFile } : null
        if (p.how === 'path') {
          // The ordinary delete, with all its checks (in use, links, git, the allowed folders), asked again now.
          if (!d.deletePath || !p.root || !p.rel) return { ok: false, reason: 'Nothing was run: the ordinary delete isn’t available here.' }
          const roots = allowedRoots()
          if (!p.path || containRefusal(p.path, roots, { path: P, ...(d.path ? { realpath: (x: string) => x } : {}) })) return { ok: false, reason: 'Nothing was deleted: its folder is outside the folders Disk clean-up may clean.' }
          const before = measure()
          const written: string[] = []
          const notes: RemovalNotes = {
            before(_id, abs, bytes) {
              const n = place ? noteRemoving(place, { at: now(), what: label, path: abs, bytes, how: 'tool', rule: `${TOOL_TASKS[p.taskId].label}: its tool isn’t on this computer, so its folder went the ordinary way after your preview`, kind: 'dir', cls: 'tool', category: p.taskId }) : null
              if (n) written.push(n)
              return true // (the owner confirmed it himself: a failed note never stops his delete)
            },
            failed(_id, part, note) {
              const n = written[written.length - 1]
              if (n && place) noteNotRemoved(place, n, { part, note })
            }
          }
          const res = await d.deletePath(p.root, p.rel, { allowed: roots, notes })
          if (!res.deleted.length) return { ok: false, reason: `Nothing was deleted: ${res.skipped[0]?.why ?? 'it couldn’t be removed'}.` }
          const after = measure()
          const space: SpaceDelta | null = before !== null && after !== null ? { volume, before, after } : null
          if (space && place && written.length) noteSpace(place, written, space)
          return { ok: true, taskId: p.taskId, estimated: res.freed, sizeKnown: true, space, output: '' }
        }
        const spec = RUNNABLE[p.taskId]
        if (!spec) return { ok: false, reason: 'Nothing was run: Evani.App has no clean-up for this.' }
        // Just before it runs: the tool is found again (and Docker's engine asked again).
        const r = find(spec.tool)
        if (r.state !== 'found') return { ok: false, reason: `Nothing was run: ${missingWhy(spec.tool, r.state, 'none')}` }
        if (spec.tool === 'docker' && (await ask(r, ['system', 'df', '--format', '{{json .}}'])).code !== 0) return { ok: false, reason: `Nothing was run: ${missingWhy('docker', 'stopped', 'none')}` }
        const before = measure()
        const n = place ? noteRemoving(place, { at: now(), what: label, path: p.path ?? TOOL_TASKS[p.taskId].label, bytes: p.sizeKnown ? p.bytes : 0, how: 'tool', rule: `Ran “${commandText([spec.tool, ...spec.args])}” after your preview`, cls: 'tool', category: p.taskId }) : null
        d.log?.(`disk clean-up: running ${commandText([spec.tool, ...spec.args])} after the owner's preview and confirm`)
        const res = await ask(r, spec.args, RUN_MS)
        if (res.code !== 0) {
          if (n && place) noteNotRemoved(place, n, { note: 'its tool stopped with an error' })
          return { ok: false, reason: `${label}: the tool stopped with an error, so it may have removed only part or nothing: ${(res.stderr || res.stdout).trim().slice(-300) || `exit code ${res.code ?? 'none'}`}` }
        }
        const after = measure()
        const space: SpaceDelta | null = before !== null && after !== null ? { volume, before, after } : null
        if (space && place && n) noteSpace(place, [n], space)
        return { ok: true, taskId: p.taskId, estimated: p.bytes, sizeKnown: p.sizeKnown, space, output: res.stdout.trim().slice(-600), ...(p.note ? { note: p.note } : {}) }
      } finally {
        running = false
      }
    }
  }
  return api
}
