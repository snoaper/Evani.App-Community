// Evani.commons: Evani.Dev's commons commands as Evani.App runs them (the clean rebuild's step A-7; the plan's DESIGN
// 5.2 and 5.7; Evani.Dev docs/EVANI_COMMONS.md "One answer").
//
//   cargo xtask commons fold|pack|status … --json
//
// Each is a hidden child process, started through run-low so it never crowds the PC. Evani.App reads one thing: the
// last line of its standard output, one JSON object. What a person would read goes to standard error and is kept
// only for the one line a failure shows. No helper is started for any of it (the fault F-43: a "pack #…" helper for
// each pack).
//
// - One command at a time per project (`openEngine` is made once per project): a fold and a pack never run side by
//   side in one checkout.
// - The answer has one shape: done (a proof), done before (`already`), a wait (never a try) or a refusal with a code;
//   `final` means the same call can never succeed. A command that printed no readable answer, crashed or ran out of
//   time is a refusal that may pass later (`error`), never a guess.
// - A command that runs too long is ended by its own process id (and the processes it started), never by name.
// - The safe point before Evani.App closes (REPO-16's brief wait; the 28 Nov 2026 restart that cut a fold off in the middle
//   of `git worktree add`): a command that changes the checkout (`changesRepo`) is one save. Once Evani.App starts to close
//   (Restart & update, Pause all and quit, any quit), `savePoint.hold(true)` lets no new save start (its answer is the wait
//   `app-closing`: nothing ran, and the flow runs it again after the restart), and `savePoint.settle()` waits for the one
//   in flight, up to SAVE_SETTLE_MS. The engine has no clean cancel (its fold renews a lease and undoes a dead fold's half
//   move itself), so past the bound Evani.App closes anyway and that save is the one recorded as cut off.
// - Each save in flight is written down (`savePoint.journal`, a small file in Evani.App's data folder) and struck off when
//   it ends: one still there at the next start was cut off (a crash, a power cut, the bound), and the flow says so plainly
//   (`takeCutOff`). It is never cleared up by hand: the engine's next fold takes the lease over and clears its leftovers.
//
// No Electron here; tests run a stand-in program (tests/commonsFlow/fakes/engine.mjs).

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { killTree } from '../killTree'

export interface EngineRun {
  code: number | null
  stdout: string
  stderr: string
}
export type EngineAnswer =
  | { ok: true; already: boolean; proof: Record<string, unknown> }
  | { ok: false; wait: { reason: string; words: string; retry_after_s: number } }
  // `next: 'author'`, `files`, `one_time_merge` (Evani.Dev engine c3b341226, 4 Dec 2026): a final refusal the round's own
  // author can clear (merge-conflict, check-failed, no-closeup) says so; a merge conflict names its files, and whether only the
  // shared registration files clash (the guide's one-time merge).
  | { ok: false; refused: { code: string; words: string; final: boolean; problems?: unknown[]; output?: string; next?: 'author'; files?: string[]; one_time_merge?: boolean } }
// Where the commands run: a command line (the engine's, up to but not including "commons") started in the project's
// main folder, or a function that stands in for it.
export type EngineSource = { command: string[]; cwd: string; timeoutMs?: number; env?: Record<string, string> } | { run(args: string[]): Promise<EngineRun>; cwd?: string }
// What a save is for, so a cut-off one can be told on its column (the next start's notice).
export interface SaveFor {
  column?: string
  block?: string
}
// `first`: a merge again's own command (its dry-run pack, its fold) takes its turn ahead of the commands only waiting in
// the lane, never ahead of the one running (4 Dec 2026, Evani.Dev columns 172, 176, 184: other columns' folds queued before
// it landed first and each time made its fold clash again). Commands asked `first` keep their order among themselves.
export interface CommandFor extends SaveFor {
  first?: boolean
}
export interface Engine {
  // Runs `commons <args…> --json`, after any command already waiting (`first`: after only those asked `first`).
  commons(args: string[], o?: CommandFor): Promise<EngineAnswer>
  // True while a command is running or waiting its turn.
  running(): boolean
}

export const ENGINE_TIMEOUT_MS = 45 * 60_000
const MAX_OUTPUT = 4_000_000
const line = (v: unknown, fallback: string): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  return s || fallback
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
// What a refused command printed for a person (its standard error), kept for the one place a person reads it: the end of
// it (where a compiler's error is), colour codes and control characters taken out, lines kept. The Ocean Voyage scene
// (28 Nov 2026): the engine said "its output is above" and Evani.App threw that output away, so the owner saw nothing.
export const OUTPUT_KEEP = 6000
export function outputTail(stderr: string, max = OUTPUT_KEEP): string {
  const clean = stderr
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l, i, all) => l || (i > 0 && all[i - 1]))
    .join('\n')
    .trim()
  return clean.length > max ? `…\n${clean.slice(clean.length - max).replace(/^[^\n]*\n/, '')}` : clean
}

// A command that never ran its own code (2 Dec 2026, Evani.Dev columns 150, 153, 158: "The Evani.app check failed 5 times:
// the engine's command gave no answer"). Three ways, none of them the engine's answer to the request:
//   - exit 0xC0000142 (3221225794, STATUS_DLL_INIT_FAILED): Windows could not start the process (it ran out of desktop
//     heap under load: about 133 Evani.App processes, the CPU at 75–90 %);
//   - exit 101 with "Access is denied" (os error 5) or "used by another process" (os error 32): cargo could not replace
//     evani-xtask.exe while another xtask of the same checkout was running it, so it never ran the command;
//   - exit 1 with nothing at all on either output: the process died before it printed a line.
// Each is the computer, not the request: a wait (ENGINE_START_REASON) tried again after a longer pause each time, never one
// of the step's five tries (openEngine counts them; after ENGINE_START_WAITS in a row it is a failed try after all, so a
// command that can never start still ends in one plain reason).
export const ENGINE_START_REASON = 'engine-start'
const DLL_INIT_FAILED = new Set([3221225794, -1073741502])
export const LAUNCHER_BUSY = 75
export function startFailure(run: EngineRun): string | null {
  const out = run.stdout.trim()
  const err = run.stderr.trim()
  if (run.code !== null && DLL_INIT_FAILED.has(run.code)) return 'Windows could not start the engine’s command while the computer was this busy'
  if (run.code === 101 && out === '' && /access is denied|os error 5\b|used by another process|os error 32\b/i.test(err)) return 'the engine’s command could not be rebuilt while another command of the same checkout was running it'
  if (run.code === 1 && out === '' && err === '') return 'the engine’s command ended before it printed anything'
  // The engine's launcher (Evani.Dev engine bee2657c2, 3 Dec 2026): exit 75 is "busy, try again shortly" (EX_TEMPFAIL),
  // never the engine's answer. Exit 70 (EX_SOFTWARE: the tool can't be built or started) stays a real failure.
  if (run.code === LAUNCHER_BUSY) return 'the engine’s launcher was busy and asked to be tried again shortly'
  return null
}
// How many such starts in a row wait before one counts as a failed try, and the pauses between them (doubling, at most 15 min).
export const ENGINE_START_WAITS = 8
export const engineStartAfterS = (n: number): number => Math.min(900, 30 * 2 ** Math.max(0, n - 1))

// A refusal's route back to the round's author, as the engine gives it (only the fields it may carry, cut to size).
function authorRoute(r: Record<string, unknown>): { next?: 'author'; files?: string[]; one_time_merge?: boolean } {
  const files = Array.isArray(r.files) ? r.files.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 30).map((x) => x.trim().slice(0, 300)) : []
  return { ...(r.next === 'author' ? { next: 'author' as const } : {}), ...(files.length ? { files } : {}), ...(r.one_time_merge === true ? { one_time_merge: true } : {}) }
}

// The one JSON object on the last line of standard output, as an answer; anything else is a refusal that may pass later.
export function readAnswer(run: EngineRun): EngineAnswer {
  const lines = run.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const last = lines.at(-1) ?? ''
  let v: unknown = null
  try {
    v = last.startsWith('{') ? JSON.parse(last) : null
  } catch {
    v = null
  }
  const none = (): EngineAnswer => {
    const said = line(run.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1), 'it printed nothing')
    return { ok: false, refused: { code: 'error', words: `The engine’s command gave no answer (exit ${run.code ?? 'none'}): ${said}`, final: false } }
  }
  if (!isObj(v) || typeof v.ok !== 'boolean') return none()
  if (v.ok) return isObj(v.proof) ? { ok: true, already: v.already === true, proof: v.proof } : none()
  if (isObj(v.wait)) {
    const after = typeof v.wait.retry_after_s === 'number' && v.wait.retry_after_s > 0 ? v.wait.retry_after_s : 60
    return { ok: false, wait: { reason: line(v.wait.reason, 'busy'), words: line(v.wait.words, 'The engine says not now'), retry_after_s: after } }
  }
  if (isObj(v.refused)) {
    const output = outputTail(run.stderr)
    return { ok: false, refused: { code: typeof v.refused.code === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(v.refused.code) ? v.refused.code : 'error', words: line(v.refused.words, 'The engine refused it and gave no reason'), final: v.refused.final === true, ...(Array.isArray(v.refused.problems) ? { problems: v.refused.problems.slice(0, 50) } : {}), ...(output ? { output } : {}), ...authorRoute(v.refused) } }
  }
  return none()
}

// Starts the command hidden and collects what it prints. It never throws: a command that could not start is exit 1.
export function runCommand(source: { command: string[]; cwd: string; timeoutMs?: number; env?: Record<string, string> }, args: string[]): Promise<EngineRun> {
  return new Promise((resolve) => {
    const [program, ...first] = source.command
    let out = ''
    let err = ''
    let done = false
    const finish = (code: number | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stdout: out, stderr: err })
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(program, [...first, ...args], { cwd: source.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(source.env ?? {}) } })
    } catch (error) {
      resolve({ code: 1, stdout: '', stderr: `The command could not be started: ${(error as Error).message}` })
      return
    }
    const timer = setTimeout(() => {
      err += '\nThe command ran out of time and was ended'
      // Its own process, and on Windows the processes it started: by process id, never by name.
      try {
        if (process.platform === 'win32' && child.pid) void killTree(child.pid)
        else child.kill('SIGKILL')
      } catch {
        // It ended by itself in the meantime.
      }
      finish(null)
    }, source.timeoutMs ?? ENGINE_TIMEOUT_MS)
    child.stdout?.on('data', (d: Buffer) => {
      if (out.length < MAX_OUTPUT) out += d.toString('utf8')
    })
    child.stderr?.on('data', (d: Buffer) => {
      if (err.length < MAX_OUTPUT) err += d.toString('utf8')
      if (err.length >= MAX_OUTPUT) err = err.slice(-200_000)
    })
    child.on('error', (error) => {
      err += `\nThe command could not be started: ${error.message}`
      finish(1)
    })
    child.on('close', (code) => finish(code))
  })
}

// One lane per checkout for all of Evani.App: the flow's engine and the scene desk's (commonsSceneWiring.ts) each opened their
// own, so a scene command's `cargo xtask` could rebuild evani-xtask.exe while the flow's fold was running it ("Access is
// denied", exit 101). Every command started in one folder now waits for the one before it, whoever opened the engine.
// One command runs at a time in a lane; the rest wait in order, those asked `first` (CommandFor) ahead of the others.
interface Lane {
  busy: boolean
  queue: { first: boolean; go: () => void }[]
}
const lanes = new Map<string, Lane>()
const laneKey = (cwd: string): string => path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
// Is anything running or waiting in this lane?
const laneBusy = (key: string): boolean => {
  const l = lanes.get(key)
  return l !== undefined && (l.busy || l.queue.length > 0)
}
// Starts the lane's next command when none runs; an empty, idle lane is let go.
function laneNext(key: string): void {
  const l = lanes.get(key)
  if (l === undefined || l.busy) return
  const item = l.queue.shift()
  if (item === undefined) {
    lanes.delete(key)
    return
  }
  l.busy = true
  item.go()
}
// Queues `job` in the lane; it starts at its turn, never in the same tick it was asked (as a promise chain did).
function laneRun<T>(key: string, first: boolean, job: () => Promise<T>, fallback: (error: unknown) => T): Promise<T> {
  return new Promise<T>((resolve) => {
    let l = lanes.get(key)
    if (l === undefined) {
      l = { busy: false, queue: [] }
      lanes.set(key, l)
    }
    const lane = l
    const go = (): void => {
      void Promise.resolve()
        .then(job)
        .then(resolve, (error) => resolve(fallback(error)))
        .finally(() => {
          lane.busy = false
          laneNext(key)
        })
    }
    const item = { first, go }
    const at = first ? lane.queue.findIndex((x) => !x.first) : -1
    if (at < 0) lane.queue.push(item)
    else lane.queue.splice(at, 0, item)
    laneNext(key)
  })
}
// A read waiting for its turn in a lane, by the lane and its arguments (3 Dec 2026, Evani.Dev 17:26-21:00 UTC): every online
// check and every heartbeat asked `commons status` for itself, and on a PC at 75-100 % CPU one status took about 12 minutes
// at below-normal priority, so the ~20 online checks started at 17:26-17:46 queued four hours of the same read in the lane,
// and every hand-in's dry-run pack, fold, pack and send waited behind them. A read that changes nothing (changesRepo false)
// asked while the same read still waits for its turn now joins that one: one command, the same answer to each. Once it has
// started, a new ask queues a fresh one (it may come after a change).
const waitingReads = new Map<string, Promise<EngineAnswer>>()
let engines = 0

export function openEngine(source: EngineSource): Engine {
  let waiting = 0
  let startFails = 0
  const cwd = source.cwd ?? ''
  const shared = 'command' in source && cwd !== '' ? laneKey(cwd) : null
  // A stand-in source (a function) has a lane of its own; a command line shares its checkout's.
  const readLane = shared ?? `engine#${++engines}`
  // A start that failed (startFailure): a wait with a longer pause each time, up to ENGINE_START_WAITS in a row.
  const answerOf = (r: EngineRun): EngineAnswer => {
    const why = startFailure(r)
    if (why === null) {
      startFails = 0
      return readAnswer(r)
    }
    startFails += 1
    if (startFails > ENGINE_START_WAITS) {
      startFails = 0
      return { ok: false, refused: { code: 'error', words: `The engine’s command could not start ${ENGINE_START_WAITS + 1} times in a row (exit ${r.code ?? 'none'}): ${why}`, final: false } }
    }
    const after = engineStartAfterS(startFails)
    return { ok: false, wait: { reason: ENGINE_START_REASON, words: line(`The engine’s command didn’t start (exit ${r.code ?? 'none'}): ${why}. It is tried again by itself in ${after < 60 ? `${after} s` : `${after / 60} min`}; this is not a failed try`, 'The engine’s command didn’t start'), retry_after_s: after } }
  }
  return {
    commons(args, o) {
      const reads = !changesRepo(args)
      const readKey = reads ? `${readLane}\0${args.filter((a) => a !== '--json').join('\0')}` : ''
      const joined = reads ? waitingReads.get(readKey) : undefined
      if (joined) return joined
      // Only a read queued behind another command waits for its turn (one asked of an idle lane starts at once).
      const behind = laneBusy(readLane)
      waiting += 1
      const failed = (error: unknown): EngineAnswer => ({ ok: false, refused: { code: 'error', words: `The engine’s command could not be run: ${line((error as Error)?.message, 'no reason was given')}`, final: false } })
      const run = laneRun(readLane, o?.first === true, async (): Promise<EngineAnswer> => {
        // Its turn: a later ask of the same read queues a fresh one.
        if (reads && waitingReads.get(readKey) === run) waitingReads.delete(readKey)
        // Asked at its turn, not when it was queued: a save queued before the hold and reached after it never starts.
        const done = changesRepo(args) ? savePoint.begin({ cwd, what: saveName(args), ...(o?.column ? { column: o.column } : {}), ...(o?.block ? { block: o.block } : {}) }) : () => {}
        if (done === null) {
          waiting -= 1
          return HELD_ANSWER
        }
        try {
          const all = ['commons', ...args, ...(args.includes('--json') ? [] : ['--json'])]
          return answerOf('run' in source ? await source.run(all) : await runCommand(source, all))
        } catch (error) {
          return failed(error)
        } finally {
          done()
          waiting -= 1
        }
      }, failed)
      if (reads && behind) waitingReads.set(readKey, run)
      return run
    },
    running: () => waiting > 0
  }
}

// ---- The safe point before Evani.App closes ----

// How long a closing Evani.App waits for a save already in flight (REPO-16's brief wait): a fold's git steps take seconds,
// its project check a minute or so. Past it Evani.App closes anyway (the engine has no clean cancel) and that save is told
// as cut off at the next start.
export const SAVE_SETTLE_MS = 2 * 60_000
// The one line the update window shows while it waits.
export const SAVE_WAIT_WORDS = 'Finishing a save in Evani.commons…'
export const HELD_REASON = 'app-closing'
export const HELD_ANSWER: EngineAnswer = { ok: false, wait: { reason: HELD_REASON, words: 'Evani.App is closing, so this save into the project starts again once it is open', retry_after_s: 60 } }

// Commands that only read or only look (a dry run, an explanation): they never wait and never hold Evani.App open. Every
// other commons command is a save into the checkout (fold, keep-local, take-live, import, pack, a scene's new, edit and
// compose); an unknown one counts as a save, the safe side.
const READS = new Set(['status', 'stats', 'scene check', 'scene needs', 'scene blocks', 'scene styles'])
const headOf = (args: readonly string[]): string => (args[0] === 'scene' ? `scene ${args[1] ?? ''}`.trim() : (args[0] ?? ''))
export function changesRepo(args: readonly string[]): boolean {
  if (args.includes('--dry-run') || args.includes('--explain')) return false
  const head = headOf(args)
  if (head === 'load-scan') return args.includes('--repair')
  return !READS.has(head)
}
const saveName = (args: readonly string[]): string => headOf(args) || 'command'

export interface SaveRecord {
  id: string
  cwd: string
  what: string
  column?: string
  block?: string
  // When it started (ISO), and the Evani.App that ran it (its process id).
  at: string
  pid: number
}
export interface SettleResult {
  waitedMs: number
  // Saves still running when the bound came: Evani.App closes with them, and the next start tells them.
  cutOff: SaveRecord[]
}
export interface SavePoint {
  // Where saves in flight are written down. What the file holds now is from the last run: those saves were cut off.
  journal(file: string): void
  // A save starts: null while Evani.App is closing (it must not start); otherwise the function that ends it.
  begin(r: { cwd: string; what: string; column?: string; block?: string }): (() => void) | null
  // On while Evani.App closes (no new save starts); off again when the close was called off.
  hold(on: boolean): void
  holding(): boolean
  inFlight(): SaveRecord[]
  // Hold, then wait for the saves in flight, up to `boundMs` (SAVE_SETTLE_MS). `say` gets the one line, only if it waits.
  settle(o?: { boundMs?: number; say?: (words: string) => void }): Promise<SettleResult>
  // The saves cut off last time in this checkout, once: the flow tells each, then they are gone.
  takeCutOff(cwd: string): SaveRecord[]
  // Tests only: a fresh start.
  reset(): void
}

// Saves of Evani.App's own that share the safe point but settle themselves at start-up, so the flow never tells them: the
// merge line's move (settled by git alone: mergeLineCore.ts) and the file desk's join (finished or undone: fileDeskAcceptCore.ts).
export const OWN_RECOVERY = new Set(['merge', 'file-join'])
const isRecord = (r: unknown): r is SaveRecord => isObj(r) && typeof r.id === 'string' && typeof r.cwd === 'string' && typeof r.what === 'string' && typeof r.at === 'string' && typeof r.pid === 'number'
const sameDir = (a: string, b: string): boolean => {
  const k = (p: string): string => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return !!a && !!b && k(a) === k(b)
}

function makeSavePoint(): SavePoint {
  const running = new Map<string, SaveRecord>()
  const idle: (() => void)[] = []
  let held = false
  let n = 0
  let file: string | null = null
  let found: SaveRecord[] = []
  const write = (): void => {
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ format: 'evani-commons-saves/1', saves: [...running.values()] }))
      fs.renameSync(tmp, file)
    } catch {
      // The record only lets the next start say a save was cut off; it never stops one.
    }
  }
  const readFile = (f: string): SaveRecord[] => {
    try {
      const v = JSON.parse(fs.readFileSync(f, 'utf8')) as { saves?: unknown }
      return Array.isArray(v.saves) ? v.saves.filter(isRecord) : []
    } catch {
      return []
    }
  }
  return {
    journal(at) {
      file = at
      found = readFile(at).filter((r) => r.pid !== process.pid)
      write()
    },
    begin(r) {
      if (held) return null
      const id = `${process.pid}-${Date.now().toString(36)}-${++n}`
      running.set(id, { id, cwd: r.cwd, what: r.what, ...(r.column ? { column: r.column } : {}), ...(r.block ? { block: r.block } : {}), at: new Date().toISOString(), pid: process.pid })
      write()
      let ended = false
      return () => {
        if (ended) return
        ended = true
        running.delete(id)
        write()
        if (running.size === 0) for (const f of idle.splice(0)) f()
      }
    },
    hold(on) {
      held = on
    },
    holding: () => held,
    inFlight: () => [...running.values()],
    async settle(o = {}) {
      held = true
      const t0 = Date.now()
      if (running.size === 0) return { waitedMs: 0, cutOff: [] }
      o.say?.(SAVE_WAIT_WORDS)
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          const i = idle.indexOf(done)
          if (i >= 0) idle.splice(i, 1)
          resolve()
        }
        const timer = setTimeout(done, o.boundMs ?? SAVE_SETTLE_MS)
        timer.unref?.()
        idle.push(done)
      })
      return { waitedMs: Date.now() - t0, cutOff: [...running.values()] }
    },
    takeCutOff(cwd) {
      const mine = found.filter((r) => sameDir(r.cwd, cwd) && !OWN_RECOVERY.has(r.what))
      found = found.filter((r) => !mine.includes(r))
      return mine
    },
    reset() {
      running.clear()
      idle.splice(0)
      held = false
      file = null
      found = []
    }
  }
}
// One for all of Evani.App: every project's engine (the flow's and the scene desk's) shares it.
export const savePoint: SavePoint = makeSavePoint()

// The plain line a cut-off save is told with at the next start.
export function cutOffWords(r: SaveRecord): string {
  const what = r.what === 'fold' ? `folding ${r.block ?? 'a block'} into the project` : r.what === 'keep-local' ? `keeping this PC’s copy of ${r.block ?? 'a block'}` : `the engine’s ${r.what}`
  const when = r.at.slice(0, 16).replace('T', ' ')
  return `A save into the project (${what}) was cut off when Evani.App closed (${when} UTC). What clears it: nothing by hand; the engine’s next fold takes its lease over and clears what the cut-off one left (its scratch worktree, a half-done move), and the column runs it again by itself. Never delete git’s lock files or the worktree by hand`
}
