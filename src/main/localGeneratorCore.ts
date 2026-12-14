// The job queue for local generators (src/shared/localGenerators.ts): one job at a time on this
// PC (a video model uses the whole graphics card), a headroom check before each job, the launcher
// started at below-normal priority, progress read from its output, cancel by process id, and the
// result saved into the calling project. The ComfyUI MCP pattern: start gives a job id, status
// polls it (queued, waiting for room, running with progress, done, failed, cancelled), cancel
// stops it, and the output has an id and a saved path.
//
// No Electron: localGenerators.ts wires it to the resource checker, the app-owned launcher and the
// tools; tests/localGenerator.test.mjs drives it with a fake launcher (a node script).

import fs from 'node:fs'
import path from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { VIDEO_OUTPUT_DIR, launcherArgs, launcherText, secondsOf, type GeneratorCatalogEntry, type VideoRequest } from '../shared/localGenerators'
import type { MachineSample } from './resourceCheckCore'
import { usedPercents } from './resourceCheckCore'

export type JobState = 'queued' | 'waiting' | 'running' | 'done' | 'failed' | 'cancelled'

export interface GeneratorJob {
  id: string // "vj-1a2b3c"
  projectId: string
  projectName: string
  generatorId: string
  generatorName: string
  purpose: string
  request: VideoRequest
  output: string // full path of the file it makes
  outputRel: string // the same, inside the project ("generated/video/clip-….mp4")
  state: JobState
  queuedAt: number
  startedAt?: number
  endedAt?: number
  progress?: number // 0-100 within the current stage
  stage?: string // "Stage 2 of 2", in the launcher's words
  pid?: number
  error?: string
  waitingFor?: string // why it hasn't started (the PC is busy)
  sizeBytes?: number
  tail: string[] // the launcher's last lines (for a plain error)
}

export interface JobRunnerDeps {
  now(): number
  newId(): string
  spawn(file: string, args: string[], opts: SpawnOptions): ChildProcess
  // The app-owned launcher (procOwner.ts appOwnedCommand): ends with Evani.App even after a crash. Null: start directly.
  wrap?(file: string, args: string[]): { file: string; args: string[] } | null
  lower(pid: number): void // below-normal priority
  killTree(pid: number): void // the process and everything it started
  headroom(entry: GeneratorCatalogEntry): Promise<{ ok: boolean; why?: string }>
  // Why every new job waits now, with no time limit (a live stream is on: liveProtectCore.ts), or null.
  // A held job starts when it ends; the wait for room counts from then.
  hold?(): string | null
  programPath(program: 'powershell' | 'node'): string
  onChange?(): void
  log?(line: string): void
  recheckMs?: number // how often a waiting job looks again (default 30 s)
  waitForRoomMs?: number // how long it waits for room (default 20 minutes)
  maxRunMs?: number // the longest a job may run (default 4 hours)
  keepDone?: number // finished jobs remembered (default 50)
  headroomTimeoutMs?: number // a headroom check that doesn't answer counts as "no room" (default 60 s)
  drainMs?: number // how long the next job waits for a stopped one's processes to end (default 2 minutes)
}

export interface StartInput {
  projectId: string
  projectName: string
  projectPath: string
  generatorId: string
  generatorName: string
  root: string
  entry: GeneratorCatalogEntry
  purpose: string
  request: VideoRequest
  outputRel: string // inside the project: generated/video/clip-….mp4
  forbidden?: readonly string[] // folders a start image may never come from (Evani.App's data, the keys folder)
}

const TAIL = 30

// ---- Where files may be ----

const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
const real = (p: string) => fs.realpathSync.native(p)

// Whether `p` is `folder` or inside it (both already resolved).
export function within(folder: string, p: string): boolean {
  const rel = path.relative(folder, p)
  if (rel === '') return true
  return !path.isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..'
}

// The clip's place inside the project: generated/video/clip-<…>.mp4 and nothing else.
export function outputRelProblem(rel: string): string | null {
  const s = String(rel ?? '')
  const parts = s.replace(/\\/g, '/').split('/')
  if (path.isAbsolute(s) || /^[a-z]:/i.test(s) || parts.some((p) => !p || p === '.' || p === '..'))
    return `The clip must be saved inside the project, under ${VIDEO_OUTPUT_DIR}.`
  if (parts.slice(0, -1).join('/') !== VIDEO_OUTPUT_DIR || !/^clip-[a-z0-9-]{1,80}\.mp4$/.test(parts[parts.length - 1]))
    return `The clip must be saved as ${VIDEO_OUTPUT_DIR}/clip-….mp4 in the project.`
  return null
}

// Makes <project>/generated/video if it's missing, one folder at a time, refusing a link or
// junction on the way (it would put the clip outside the project), then checks the real folder
// is the project's own. Returns a plain problem, or null.
export function prepareVideoFolder(projectPath: string, outputRel: string): string | null {
  const bad = outputRelProblem(outputRel)
  if (bad) return bad
  let realProject: string
  try {
    realProject = real(projectPath)
  } catch {
    return 'The project folder isn’t there any more.'
  }
  const leads = `The ${VIDEO_OUTPUT_DIR} folder in this project leads somewhere outside it (a link or junction), so nothing was saved there.`
  let dir = projectPath
  for (const part of VIDEO_OUTPUT_DIR.split('/')) {
    dir = path.join(dir, part)
    let st: fs.Stats | null = null
    try {
      st = fs.lstatSync(dir)
    } catch {
      // Not there yet.
    }
    if (st?.isSymbolicLink()) return leads
    if (st && !st.isDirectory()) return `${path.relative(projectPath, dir)} in the project is a file, not a folder.`
    if (!st) {
      try {
        fs.mkdirSync(dir)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return `Couldn’t make the folder for it: ${(e as Error).message}`
      }
    }
  }
  try {
    if (fold(real(dir)) !== fold(path.join(realProject, ...VIDEO_OUTPUT_DIR.split('/')))) return leads
  } catch (e) {
    return `Couldn’t make the folder for it: ${(e as Error).message}`
  }
  const output = path.join(projectPath, outputRel)
  try {
    fs.lstatSync(output)
    return `Something is already saved at ${outputRel.replace(/\\/g, '/')}.`
  } catch {
    return null // free
  }
}

// Whether anything (even a link that leads nowhere) is at `p`.
export function taken(p: string): boolean {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

const IMAGE = /\.(png|jpe?g|webp)$/i

// A start image: a PNG, JPG or WebP file really inside the project (links and junctions followed
// first), never in Evani.App's data folder or the keys folder. The real path, or a plain problem.
export function imagePathCheck(img: string, projectPath: string, forbidden: readonly string[] = []): { path: string } | { problem: string } {
  const p = String(img ?? '').trim()
  if (!p || !path.isAbsolute(p) || !IMAGE.test(p)) return { problem: 'image_path must be the full path of a PNG, JPG or WebP picture inside this project.' }
  let file: string
  try {
    file = real(p)
    if (!fs.statSync(file).isFile()) return { problem: `${p} isn’t a picture file.` }
  } catch {
    return { problem: `There is no picture at ${p}.` }
  }
  if (!IMAGE.test(file)) return { problem: 'image_path must be a PNG, JPG or WebP picture.' }
  for (const f of forbidden) {
    if (!f) continue
    let root = path.resolve(f)
    try {
      root = real(f)
    } catch {
      // Not there: compare as written.
    }
    if (within(root, file) || within(path.resolve(f), file)) return { problem: 'image_path can’t be a picture from Evani.App’s own data folder or the keys folder.' }
  }
  let project: string
  try {
    project = real(projectPath)
  } catch {
    return { problem: 'The project folder isn’t there any more.' }
  }
  if (!within(project, file)) return { problem: 'image_path must be a picture inside this project. Copy the picture into the project first, then give its full path.' }
  return { path: file }
}

// The launcher's progress: a tqdm bar ("40%|████") or "Step 12/30"; a stage line ("Stage 1 of 2").
export function parseProgress(line: string): {
  progress?: number
  stage?: string
} {
  const out: { progress?: number; stage?: string } = {}
  const pct = /(\d{1,3})%\s*\|/.exec(line) ?? /\bprogress[:\s]+(\d{1,3})\s*%/i.exec(line)
  if (pct) {
    const n = Number(pct[1])
    if (n >= 0 && n <= 100) out.progress = n
  } else {
    const step = /\b(?:step|frame|block)s?\s+(\d+)\s*(?:\/|of)\s*(\d+)\b/i.exec(line)
    if (step && Number(step[2]) > 0) out.progress = Math.min(100, Math.round((100 * Number(step[1])) / Number(step[2])))
  }
  const stage = /\b(stage|pass)\s+(\d+)(?:\s*(?:\/|of)\s*(\d+))?/i.exec(line)
  if (stage) out.stage = `${stage[1][0].toUpperCase()}${stage[1].slice(1).toLowerCase()} ${stage[2]}${stage[3] ? ` of ${stage[3]}` : ''}`
  return out
}

// What went wrong, in plain words, from the launcher's last lines.
export function plainError(tail: readonly string[], code: number | null): string {
  const text = tail.join('\n')
  if (/out of memory|CUDA error: out of memory|OutOfMemoryError/i.test(text))
    return 'The graphics card ran out of memory. Try a smaller size (e.g. 768 x 512 with 49 frames) or close other programs that use it.'
  if (/gated Gemma encoder is not installed/i.test(text)) return 'Its text encoder (Gemma) isn’t installed yet: the owner has to accept the Gemma licence and finish setup first.'
  const lines = tail.map((l) => l.trim()).filter((l) => l && !/^(At |\+ |~+$|CategoryInfo|FullyQualifiedErrorId)/.test(l) && !/^\s*\+\s/.test(l) && !/^\d{1,3}%\s*\|/.test(l))
  const err = [...lines].reverse().find((l) => /error|exception|missing|must|failed|cannot|can't|not found|throw/i.test(l)) ?? lines[lines.length - 1]
  const cleaned = (err ?? '').replace(/^.*?\.ps1\s*:\s*/, '').replace(/^(ERROR|Error|Exception):\s*/, '')
  return cleaned ? `It stopped with an error: ${cleaned.slice(0, 300)}` : `It stopped without saying why (exit code ${code ?? 'unknown'}).`
}

// Whether the PC has room for a heavy generator job (the owner's budget, default 80%). Waits
// when RAM, CPU or the graphics card are near or over it, or the card's free memory is too small.
export function headroomVerdict(s: MachineSample, budget: number, needs: { freeVramGb?: number; freeRamGb?: number } = {}): { ok: boolean; why?: string } {
  const used = usedPercents(s)
  const near = (v: number | null) => v !== null && v >= budget - 10
  const why: string[] = []
  if (near(used.RAM)) why.push(`memory is ${used.RAM}% used`)
  if (near(used.CPU)) why.push(`the processor is ${used.CPU}% busy`)
  if (near(used.GPU)) why.push(`the graphics card is ${used.GPU}% busy`)
  const GB = 1024 ** 3
  if (needs.freeRamGb && s.ram.totalBytes > 0 && s.ram.freeBytes < needs.freeRamGb * GB)
    why.push(`only ${(s.ram.freeBytes / GB).toFixed(1)} GB of memory is free (it needs about ${needs.freeRamGb} GB)`)
  // Free graphics memory only when both figures were read now (a kept card size alone says nothing about what is free).
  if (needs.freeVramGb && s.gpu.vramTotalBytes && s.gpu.vramUsedBytes !== undefined) {
    const free = s.gpu.vramTotalBytes - s.gpu.vramUsedBytes
    if (free < needs.freeVramGb * GB) why.push(`only ${(free / GB).toFixed(1)} GB of graphics memory is free (it needs about ${needs.freeVramGb} GB)`)
  }
  return why.length ? { ok: false, why: `This PC is busy: ${why.join(', ')}.` } : { ok: true }
}

const minutes = (ms: number) => {
  const m = Math.round(ms / 60_000)
  return m < 1 ? 'under a minute' : m === 1 ? '1 minute' : m < 90 ? `${m} minutes` : `${(m / 60).toFixed(1)} hours`
}

// One job in plain words (the tools' status and Settings).
export function jobLine(j: GeneratorJob, now: number, position?: number): string {
  const what = `${j.id}: ${j.request.width}x${j.request.height}, ${j.request.frames} frames (about ${secondsOf(j.request.frames)} s), “${j.purpose.slice(0, 80)}”`
  switch (j.state) {
    case 'queued':
      return `${what}: queued${position ? ` (number ${position} in line)` : ''}.`
    case 'waiting':
      return `${what}: waiting for room. ${j.waitingFor ?? ''} It starts by itself when the PC is free.`
    case 'running':
      return `${what}: running for ${minutes(now - (j.startedAt ?? now))}${j.stage ? `, ${j.stage}` : ''}${j.progress !== undefined ? `, ${j.progress}%` : ''}. Saving to ${j.outputRel}.`
    case 'done':
      return `${what}: done in ${minutes((j.endedAt ?? now) - (j.startedAt ?? now))}. Saved as ${j.outputRel} (${((j.sizeBytes ?? 0) / 1024 / 1024).toFixed(1)} MB), full path ${j.output}.`
    case 'failed':
      return `${what}: failed. ${j.error ?? ''}`
    case 'cancelled':
      return `${what}: cancelled${j.error ? ` (${j.error})` : ''}. Nothing was saved.`
  }
}

export function createJobRunner(d: JobRunnerDeps) {
  const jobs: GeneratorJob[] = []
  const inputs = new Map<string, StartInput>()
  // The launcher each job started, until it has really exited (by job id). Only these process ids
  // are ever stopped, and only while they are still running (a finished one's id may be reused).
  // A stopped job's launcher stays here until it exits, and the next job waits for that (one job
  // at a time on the graphics card), up to drainMs.
  const children = new Map<string, { child: ChildProcess; pid?: number; stoppedAt?: number; givenUp?: boolean }>()
  let timer: NodeJS.Timeout | null = null
  let pumping = false
  let again = false
  const recheck = d.recheckMs ?? 30_000
  const waitMax = d.waitForRoomMs ?? 20 * 60_000
  const maxRun = d.maxRunMs ?? 4 * 3600_000
  const roomMs = d.headroomTimeoutMs ?? 60_000
  const drainMs = d.drainMs ?? 2 * 60_000
  const log = (l: string) => d.log?.(l)
  const changed = () => d.onChange?.()
  const live = (j: GeneratorJob) => j.state === 'queued' || j.state === 'waiting' || j.state === 'running'
  const heldAt = new Map<string, number>() // job → the last time it was held back (a live stream)

  const forgetOld = () => {
    const keep = d.keepDone ?? 50
    const ended = jobs.filter((j) => !live(j))
    for (const j of ended.slice(0, Math.max(0, ended.length - keep))) {
      jobs.splice(jobs.indexOf(j), 1)
      inputs.delete(j.id)
    }
  }

  const finish = (j: GeneratorJob, state: 'done' | 'failed' | 'cancelled', error?: string) => {
    j.state = state
    j.endedAt = d.now()
    delete j.pid
    delete j.waitingFor
    if (error) j.error = error
    inputs.delete(j.id)
    log(`${j.id} ${state}${error ? `: ${error}` : ''}`)
    forgetOld()
    changed()
    setImmediate(() => void pump())
  }

  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void pump()
    }, ms)
    timer.unref?.()
  }

  // Stops a job's launcher and what it started, by the process id Evani.App got when it started
  // it, only while it is still running.
  const stopChild = (id: string) => {
    const c = children.get(id)
    if (!c) return
    c.stoppedAt ??= d.now()
    if (c.pid && c.child.exitCode === null && c.child.signalCode === null) d.killTree(c.pid)
  }

  function startJob(j: GeneratorJob, input: StartInput): void {
    const t = input.entry.launcher
    const script = path.join(input.root, t.script)
    // Checked again now (the folders may have changed since the job was queued).
    const folder = prepareVideoFolder(input.projectPath, input.outputRel)
    if (folder) return finish(j, 'failed', folder)
    if (path.resolve(j.output) !== path.resolve(input.projectPath, input.outputRel)) return finish(j, 'failed', 'Its output path changed.')
    let image = ''
    if (j.request.imagePath) {
      const img = imagePathCheck(j.request.imagePath, input.projectPath, input.forbidden ?? [])
      if ('problem' in img) return finish(j, 'failed', img.problem)
      image = img.path
    }
    const prompt = launcherText(j.request.prompt)
    if (!prompt) return finish(j, 'failed', 'Its prompt is empty once cleaned up for the launcher.')
    const values: Record<string, string> = {
      prompt,
      output: j.output,
      width: String(Math.trunc(j.request.width)),
      height: String(Math.trunc(j.request.height)),
      frames: String(Math.trunc(j.request.frames)),
      seed: String(Math.trunc(j.request.seed)),
      image
    }
    // An argument array: no shell and no command string anywhere on the way (spawn without a
    // shell, evani-launch, then PowerShell's -File, which binds each one as a plain string).
    const own = launcherArgs(t, values, !!image)
    const program = d.programPath(t.program)
    const args = t.program === 'powershell' ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...own] : [script, ...own]
    const wrapped = d.wrap?.(program, args) ?? null
    let child: ChildProcess
    try {
      child = d.spawn(wrapped?.file ?? program, wrapped?.args ?? args, {
        cwd: input.root,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          OMP_NUM_THREADS: process.env.OMP_NUM_THREADS ?? '8',
          PYTHONUNBUFFERED: '1'
        }
      })
    } catch (e) {
      return finish(j, 'failed', `It couldn’t start: ${(e as Error).message}`)
    }
    j.state = 'running'
    j.startedAt = d.now()
    j.progress = 0
    delete j.waitingFor
    children.set(j.id, { child, ...(child.pid ? { pid: child.pid } : {}) })
    if (child.pid) {
      j.pid = child.pid
      d.lower(child.pid) // below normal straight away; what it starts inherits it
    }
    log(`${j.id} started (pid ${child.pid ?? '?'}) for ${j.projectName}: ${j.outputRel}`)
    changed()
    let buf = ''
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString()
      // tqdm redraws with \r: each redraw counts as a line.
      const parts = buf.split(/\r\n|\r|\n/)
      buf = parts.pop() ?? ''
      let moved = false
      for (const raw of parts) {
        const line = raw.trim()
        if (!line) continue
        j.tail.push(line.slice(0, 400))
        if (j.tail.length > TAIL) j.tail.splice(0, j.tail.length - TAIL)
        const p = parseProgress(line)
        if (p.stage && p.stage !== j.stage) {
          j.stage = p.stage
          j.progress = 0
          moved = true
        }
        if (p.progress !== undefined && p.progress !== j.progress) {
          j.progress = p.progress
          moved = true
        }
      }
      if (moved) changed()
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    let ended = false
    let giveUp: NodeJS.Timeout | null = null
    const limit = setTimeout(() => {
      if (j.state !== 'running') return
      j.error = `It ran longer than ${minutes(maxRun)}, so Evani.App stopped it.`
      stopChild(j.id)
      // It should end within moments; if it doesn't, the job ends anyway (and the queue moves on).
      giveUp = setTimeout(() => {
        if (ended || j.state !== 'running') return
        stopChild(j.id)
        finish(j, 'failed', j.error)
      }, drainMs)
      giveUp.unref?.()
    }, maxRun)
    limit.unref?.()
    const done = (code: number | null) => {
      if (ended) return
      ended = true
      clearTimeout(limit)
      if (giveUp) clearTimeout(giveUp)
      if (children.get(j.id)?.child === child) children.delete(j.id)
      setImmediate(() => void pump()) // a job waiting for this one to end
      if (buf.trim()) j.tail.push(buf.trim().slice(0, 400))
      if (j.state !== 'running') {
        removePartial(j) // what it wrote while it was being stopped
        return // cancelled or given up: already finished
      }
      let size = 0
      try {
        size = fs.statSync(j.output).size
      } catch {
        // Not there.
      }
      if (code === 0 && size > 0) {
        j.sizeBytes = size
        j.progress = 100
        writeSidecar(j)
        return finish(j, 'done')
      }
      removePartial(j)
      finish(j, 'failed', j.error ?? (code === 0 ? 'It finished but saved no video.' : plainError(j.tail, code)))
    }
    child.on('exit', (code) => done(code))
    child.on('error', (e) => {
      if (j.state === 'running') j.error = `It couldn’t start: ${e.message}`
      done(null)
    })
  }

  const removePartial = (j: GeneratorJob) => {
    try {
      fs.rmSync(j.output, { force: true })
    } catch {
      // Locked or gone: nothing to do.
    }
  }

  // What was asked, next to the clip, so it can be made again or changed later.
  const writeSidecar = (j: GeneratorJob) => {
    try {
      const side = j.output.replace(/\.mp4$/i, '.json')
      const r = j.request
      fs.writeFileSync(
        side,
        `${JSON.stringify({ id: j.id, model: j.generatorName, purpose: j.purpose, prompt: r.prompt, width: r.width, height: r.height, frames: r.frames, fps: 24, seed: r.seed, ...(r.imagePath ? { image: r.imagePath } : {}), made: new Date(j.endedAt ?? d.now()).toISOString(), seconds: secondsOf(r.frames) }, null, 2)}\n`
      )
    } catch {
      // The clip is what matters.
    }
  }

  // The headroom check, with a time limit: one that never answers counts as "no room yet" (the job
  // waits and looks again), so it can't hold the queue for ever.
  const roomFor = (entry: GeneratorCatalogEntry): Promise<{ ok: boolean; why?: string }> =>
    new Promise((resolve) => {
      const t = setTimeout(() => resolve({ ok: false, why: 'The computer check didn’t answer in time.' }), roomMs)
      t.unref?.()
      let p: Promise<{ ok: boolean; why?: string }>
      try {
        p = Promise.resolve(d.headroom(entry))
      } catch (e) {
        p = Promise.reject(e)
      }
      p.then(
        (r) => {
          clearTimeout(t)
          resolve(r && typeof r.ok === 'boolean' ? r : { ok: false, why: 'The computer check gave no answer.' })
        },
        (e) => {
          clearTimeout(t)
          resolve({ ok: false, why: `The headroom check failed (${(e as Error)?.message ?? e}).` })
        }
      )
    })

  // Whether a stopped job's processes are still ending (the next job waits for them, up to drainMs).
  const draining = (): boolean => {
    const now = d.now()
    let waiting = false
    let soonest = Infinity
    for (const [id, c] of children) {
      if (c.givenUp) continue
      const since = c.stoppedAt ?? now
      if (now - since >= drainMs) {
        c.givenUp = true
        log(`${id}: its launcher (pid ${c.pid ?? '?'}) hasn’t ended ${minutes(drainMs)} after it was stopped; stopping it again and moving on`)
        if (c.pid && c.child.exitCode === null && c.child.signalCode === null) d.killTree(c.pid)
        continue
      }
      waiting = true
      soonest = Math.min(soonest, since + drainMs - now)
    }
    if (waiting) schedule(Math.max(10, Math.min(soonest, recheck))) // its exit wakes the queue sooner
    return waiting
  }

  async function pump(): Promise<void> {
    if (pumping) {
      again = true // something changed while a check was running: look again after it
      return
    }
    pumping = true
    try {
      if (jobs.some((j) => j.state === 'running')) return
      if (draining()) return
      const next = jobs.find((j) => j.state === 'queued' || j.state === 'waiting')
      if (!next) return
      const input = inputs.get(next.id)
      if (!input) return finish(next, 'failed', 'Its request was lost.')
      const held = d.hold?.() ?? null
      if (held) {
        heldAt.set(next.id, d.now())
        const first = next.state !== 'waiting' || next.waitingFor !== held
        next.state = 'waiting'
        next.waitingFor = held
        if (first) changed()
        return schedule(Math.min(recheck, 5000))
      }
      const room = await roomFor(input.entry)
      if (next.state !== 'queued' && next.state !== 'waiting') return // cancelled meanwhile (`again` looks at the next one)
      if (!room.ok) {
        if (d.now() - Math.max(next.queuedAt, heldAt.get(next.id) ?? 0) > waitMax)
          return finish(next, 'failed', `${room.why ?? 'This PC stayed busy.'} It waited ${minutes(waitMax)} for room and gave up. Try again when the PC is less busy.`)
        const first = next.state !== 'waiting' || next.waitingFor !== room.why
        next.state = 'waiting'
        next.waitingFor = room.why
        if (first) changed()
        return schedule(recheck)
      }
      // Another graphics-card job may have started during the room check: look once more.
      const heldNow = d.hold?.() ?? null
      if (heldNow) {
        heldAt.set(next.id, d.now())
        next.state = 'waiting'
        next.waitingFor = heldNow
        changed()
        return schedule(Math.min(recheck, 5000))
      }
      heldAt.delete(next.id)
      startJob(next, input)
    } finally {
      pumping = false
      if (again) {
        again = false
        setImmediate(() => void pump())
      }
    }
  }

  return {
    // Queue a job; it starts when it's first in line and the PC has room.
    start(input: StartInput): GeneratorJob {
      const bad = outputRelProblem(input.outputRel)
      if (bad) throw new Error(bad)
      const output = path.join(input.projectPath, input.outputRel)
      const j: GeneratorJob = {
        id: `vj-${d
          .newId()
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '')
          .slice(0, 8)}`,
        projectId: input.projectId,
        projectName: input.projectName,
        generatorId: input.generatorId,
        generatorName: input.generatorName,
        purpose: input.purpose,
        request: input.request,
        output,
        outputRel: input.outputRel.replace(/\\/g, '/'),
        state: 'queued',
        queuedAt: d.now(),
        tail: []
      }
      jobs.push(j)
      inputs.set(j.id, input)
      changed()
      void pump()
      return { ...j }
    },
    get: (id: string): GeneratorJob | undefined => {
      const j = jobs.find((x) => x.id === id)
      return j ? { ...j, tail: [...j.tail] } : undefined
    },
    list: (projectId?: string): GeneratorJob[] => jobs.filter((j) => !projectId || j.projectId === projectId).map((j) => ({ ...j, tail: [...j.tail] })),
    // Its place in line (1: next), or 0 when it isn't waiting.
    position(id: string): number {
      const waiting = jobs.filter((j) => j.state === 'queued' || j.state === 'waiting')
      return waiting.findIndex((j) => j.id === id) + 1
    },
    // A job of this project only (the tools: one project never sees or stops another's jobs).
    getFor(projectId: string, id: string): GeneratorJob | undefined {
      const j = jobs.find((x) => x.id === id && x.projectId === projectId)
      return j ? { ...j, tail: [...j.tail] } : undefined
    },
    cancel(id: string, why?: string): GeneratorJob | undefined {
      const j = jobs.find((x) => x.id === id)
      if (!j || !live(j)) return j ? { ...j } : undefined
      const wasRunning = j.state === 'running'
      finish(j, 'cancelled', why)
      if (wasRunning) {
        stopChild(j.id) // the next job waits until it has really ended
        removePartial(j)
      }
      return { ...j }
    },
    cancelFor(projectId: string, id: string, why?: string): GeneratorJob | undefined {
      const j = jobs.find((x) => x.id === id && x.projectId === projectId)
      return j ? this.cancel(j.id, why) : undefined
    },
    // Ends every job (Evani.App quits, or Stop all), and stops any launcher still ending.
    cancelAll(why = 'Evani.App stopped it'): number {
      let n = 0
      for (const j of [...jobs]) if (live(j) && this.cancel(j.id, why)) n++
      for (const [id, c] of children) if (c.stoppedAt === undefined) stopChild(id)
      if (timer) clearTimeout(timer)
      timer = null
      return n
    },
    // The process ids of the launchers Evani.App started that haven't ended yet (quitting stops them).
    livePids: (): number[] => [...children.values()].filter((c) => c.pid && c.child.exitCode === null && c.child.signalCode === null).map((c) => c.pid as number),
    busy: (): GeneratorJob | undefined => jobs.find((j) => j.state === 'running'),
    pump
  }
}

export type JobRunner = ReturnType<typeof createJobRunner>
