// Shred project as a background job (no Electron; see SAFE-50). The confirmed shred (shredCore.ts runShred: stop its work, look, remove,
// forget) runs on a worker thread of its own (shredWorker.ts), so none of its file work (reading its conversations and
// records, sizing, deleting) ever runs on the main thread. What only the main process can do (shut the gate, stop its
// work, close what Evani.App left running, take it off the list) the worker asks for by message, and the main process
// answers; progress and log lines come back the same way. The wiring (shred.ts) shows the progress on the project's row
// and the result as a notice.
//
//   runShredJob({ input, confirm, seen, hooks, ... }) -> Promise<ShredResult>   (never rejects)
//
// Without the worker's file (source-only tooling), the same work runs here instead (`inProcess`).
// Tests: tests/shredBackground.test.mjs (the real worker, with the main thread's lag measured).

import fs from 'node:fs'
import { Worker, type MessagePort } from 'node:worker_threads'
import type { ShredPhase, ShredPlan, ShredResult } from '../shared/shred'
import { progressView, readProgress, runShred, sweepShredded, type ShredDeps, type ShredHooks, type ShredInput } from './shredCore'
import { shownByOthers } from './shredLaterCore'

// What the main process does for the job, asked for by the worker (shredCore.ts ShredHooks).
export type ShredJobHooks = ShredHooks

// The options that may cross to the worker (numbers only; functions stay on their side).
export interface ShredJobOpts {
  settleMs?: number
  retries?: number
  retryMs?: number
  budgetMs?: number
}

export interface ShredJobStart {
  input: ShredInput
  confirm: { token: string; typed: string }
  seen: ShredPlan | null
  hooks: ShredJobHooks
  opts?: ShredJobOpts
  // The worker's file (the bundled shredWorker.js); missing: the work runs in this thread (`inProcess`).
  workerFile?: string | URL | null
  // Tests: the worker started from this code instead (eval), e.g. one that registers the TypeScript loader first.
  workerCode?: string
  execArgv?: string[]
  // Tests only: a module the worker imports for stand-ins (a bin, a program list); its `shredDeps(arg)` gives them.
  depsModule?: string
  depsArg?: unknown
  // After a finished shred: the sweep of what the app saves again from memory, on the worker (default 15 s; 0: none).
  sweepAfterMs?: number
  // The dependencies used when it runs in this thread (the program list).
  inProcess?: Partial<ShredDeps>
  onProgress?: (p: { phase: ShredPhase; done: number; total: number }) => void
  log?: (line: string) => void
}

type HookName = 'begin' | 'stop' | 'clear' | 'forget' | 'scrubState'

type ToWorker = { t: 'ret'; id: number; ok: boolean; value?: unknown; error?: string }
type FromWorker =
  | { t: 'call'; id: number; name: HookName; args: unknown[] }
  | { t: 'log'; line: string }
  | { t: 'progress'; p: { phase: ShredPhase; done: number; total: number } }
  | { t: 'done'; result: ShredResult }
  | { t: 'fail'; why: string }

export interface ShredWorkerData {
  input: ShredInput
  confirm: { token: string; typed: string }
  seen: ShredPlan | null
  opts: ShredJobOpts
  depsModule?: string
  depsArg?: unknown
  sweepAfterMs: number
}

// The job stopped without an answer (the worker failed): what is written down stays, so Try again carries on there.
export const JOB_FAILED = (why: string): string => `The shred stopped unexpectedly (${why}). Try again carries on from where it stopped.`

function failed(input: ShredInput, why: string): ShredResult {
  const saved = readProgress(input.dataDir, input.project.id)
  const words = JOB_FAILED(why)
  return {
    ok: false,
    why: words,
    binned: saved ? saved.removed.filter((r) => r.to === 'bin').map((r) => r.path) : [],
    deleted: saved ? saved.removed.filter((r) => r.to === 'gone').map((r) => r.path) : [],
    left: [],
    removedFromList: false,
    ...(saved ? { stopped: saved.stopped, partial: { ...progressView(saved), why: words } } : {})
  }
}

const exists = (f: string | URL): boolean => {
  try {
    return fs.existsSync(f)
  } catch {
    return false
  }
}

export function runShredJob(o: ShredJobStart): Promise<ShredResult> {
  const log = o.log ?? (() => {})
  const progress = o.onProgress ?? (() => {})
  const sweepAfterMs = o.sweepAfterMs ?? 15_000
  if (!o.workerCode && (!o.workerFile || !exists(o.workerFile))) {
    log('[shred] its worker thread isn’t there, so it runs in the main process')
    return inThisThread(o, log, progress, sweepAfterMs)
  }
  return new Promise<ShredResult>((resolve) => {
    let settled = false
    const done = (r: ShredResult): void => {
      if (settled) return
      settled = true
      resolve(r)
    }
    let worker: Worker
    try {
      const data: ShredWorkerData = { input: o.input, confirm: o.confirm, seen: o.seen, opts: o.opts ?? {}, sweepAfterMs, ...(o.depsModule ? { depsModule: o.depsModule, depsArg: o.depsArg } : {}) }
      worker = o.workerCode
        ? new Worker(o.workerCode, { eval: true, workerData: data, ...(o.execArgv ? { execArgv: o.execArgv } : {}) })
        : new Worker(o.workerFile!, { workerData: data, ...(o.execArgv ? { execArgv: o.execArgv } : {}) })
    } catch (e) {
      log(`[shred] its worker thread couldn’t start (${(e as Error)?.message ?? e}), so it runs in the main process`)
      void inThisThread(o, log, progress, sweepAfterMs).then(done)
      return
    }
    const reply = (m: ToWorker): void => {
      try {
        worker.postMessage(m)
      } catch {
        // The worker is gone: its exit settles the job.
      }
    }
    worker.on('message', (m: FromWorker) => {
      if (!m || typeof m !== 'object') return
      if (m.t === 'log') log(m.line)
      else if (m.t === 'progress') progress(m.p)
      else if (m.t === 'done') {
        done(m.result)
        worker.unref() // its sweep after the shred never keeps Evani.App open
      } else if (m.t === 'fail') done(failed(o.input, m.why))
      else if (m.t === 'call') {
        const fn = o.hooks[m.name] as ((...a: unknown[]) => unknown) | undefined
        Promise.resolve()
          .then(() => (fn ? fn(...(m.args ?? [])) : undefined))
          .then(
            (value) => reply({ t: 'ret', id: m.id, ok: true, value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) }),
            (e: unknown) => reply({ t: 'ret', id: m.id, ok: false, error: String((e as Error)?.message ?? e) })
          )
      }
    })
    worker.on('error', (e) => {
      log(`[shred] its worker thread failed: ${(e as Error)?.message ?? e}`)
      done(failed(o.input, String((e as Error)?.message ?? e).slice(0, 200)))
    })
    worker.on('exit', (code) => done(failed(o.input, `its worker ended (${code})`)))
  })
}

async function inThisThread(o: ShredJobStart, log: (line: string) => void, progress: NonNullable<ShredJobStart['onProgress']>, sweepAfterMs: number): Promise<ShredResult> {
  try {
    const d: ShredDeps = { ...(o.opts ?? {}), ...(o.inProcess ?? {}), log, progress, shownElsewhere: (paths) => shownByOthers(paths, o.input.dataDir, o.input.project.id) }
    const r = await runShred(o.input, o.confirm, o.seen, d, o.hooks)
    if (r.ok && sweepAfterMs > 0) setTimeout(() => sweepShredded(o.input.dataDir, Date.now(), log, false), sweepAfterMs).unref?.()
    return r
  } catch (e) {
    log(`[shred] it failed: ${(e as Error)?.stack ?? e}`)
    return failed(o.input, String((e as Error)?.message ?? e).slice(0, 200))
  }
}

// ---- The worker's side (shredWorker.ts) ----

export async function workerMain(port: MessagePort, data: ShredWorkerData, base: Partial<ShredDeps>): Promise<void> {
  let next = 1
  const waiting = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>()
  port.on('message', (m: ToWorker) => {
    if (!m || m.t !== 'ret') return
    const w = waiting.get(m.id)
    if (!w) return
    waiting.delete(m.id)
    if (m.ok) w.ok(m.value)
    else w.no(new Error(m.error ?? 'failed'))
  })
  const call = <T>(name: HookName, ...args: unknown[]): Promise<T> =>
    new Promise<T>((ok, no) => {
      const id = next++
      waiting.set(id, { ok: ok as (v: unknown) => void, no })
      port.postMessage({ t: 'call', id, name, args } satisfies FromWorker)
    })
  const log = (line: string): void => port.postMessage({ t: 'log', line } satisfies FromWorker)
  const hooks: ShredHooks = {
    begin: () => void call('begin'),
    stop: () => call('stop'),
    clear: (paths) => call('clear', paths),
    forget: () => call('forget'),
    scrubState: () => void call('scrubState')
  }
  try {
    let deps: ShredDeps = { ...base, ...data.opts, log, progress: (p) => port.postMessage({ t: 'progress', p } satisfies FromWorker), shownElsewhere: (paths) => shownByOthers(paths, data.input.dataDir, data.input.project.id) }
    if (data.depsModule) {
      const m = (await import(data.depsModule)) as { shredDeps?: (arg: unknown) => Partial<ShredDeps> | Promise<Partial<ShredDeps>> }
      deps = { ...deps, ...((await m.shredDeps?.(data.depsArg)) ?? {}) }
    }
    const result = await runShred(data.input, data.confirm, data.seen, deps, hooks)
    port.postMessage({ t: 'done', result } satisfies FromWorker)
    if (result.ok && data.sweepAfterMs > 0) {
      await new Promise((r) => setTimeout(r, data.sweepAfterMs))
      sweepShredded(data.input.dataDir, Date.now(), log, false)
    }
  } catch (e) {
    port.postMessage({ t: 'fail', why: String((e as Error)?.message ?? e).slice(0, 200) } satisfies FromWorker)
  }
  port.close()
}
