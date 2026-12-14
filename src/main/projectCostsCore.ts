// Project Cost Tracker, the part without Electron (tests load this directly).
//
// Listens to the shared transcript scan (transcriptFeed.ts): for each Claude
// account it hands every API response found under a project's transcript folder
// to that project's ledger (src/shared/projectCosts.ts). Nothing here reads
// transcripts on its own, polls, or calls a model.
//
// Each project has one file, <dir>/<project id>.json: rows (token counts per
// message id), how far each transcript has been read, and names. It is written
// to a temporary file and renamed over the old one, so a crash can't leave half
// a file, and it holds the rows and the read positions together, so a restart
// carries on exactly where it stopped and never counts anything twice.
// Writes are batched: a burst of messages is one write a few seconds later.

import fs from 'node:fs'
import path from 'node:path'
import {
  addUsage,
  buildCostReport,
  costReportSteps,
  countsFromModelUsage,
  emptyLedger,
  indexLedger,
  parseLedger,
  serializeLedger,
  sourceOfFile,
  type CostLedger,
  type CostNames,
  type CostReport,
  type LedgerIndex
} from '../shared/projectCosts'
import type { MessageUsage } from '../shared/usageCost'
import { projectSlug } from './accountDirs'
import { atomicRenameSync } from './atomicRenameCore'
import { writeFileAtomicSync } from './atomicWriteCore'
import { meterWrite } from './writeMeterCore'
import type { FileInfo, TranscriptListener } from './transcriptFeed'
import { runPaced } from './pacedCore'

const SAVE_DELAY = 4000 // the open panel hears about a change this soon
const DISK_DELAY = 30_000 // a changed ledger is written to disk at most this often
// A big ledger waits longer, in step with its size (disk-writes job, 7 Dec 2026: two ledgers of 22.8 and 14.5 MB were
// rewritten whole every 30 s while helpers worked, about 1.2 MB/s of the app's own disk writing). Each MB adds one
// DISK_DELAY, up to MAX_DISK_DELAY. Nothing is lost by waiting: the rows and read positions are written together, so a
// crash only means the transcripts are read again from the saved positions (repeats are ignored). Usage that has no
// transcript (recordHelper) can't be read again and is never kept waiting past DISK_DELAY.
const DISK_DELAY_PER = 1024 * 1024
const MAX_DISK_DELAY = 5 * 60_000

// How long a changed ledger of `bytes` may wait before it is written (`base`: the tracker's saveDelay).
export function diskDelayFor(bytes: number, base: number): number {
  if (!(bytes > DISK_DELAY_PER)) return base
  return Math.max(base, Math.min(MAX_DISK_DELAY, Math.round((base * bytes) / DISK_DELAY_PER)))
}

export interface CostProject {
  id: string
  path: string
}

export interface CostTrackerOptions {
  dir: string | null // where the ledger files live (null: memory only)
  now?: () => number
  // Called a moment after a project's ledger changed (and was saved): the open panel refreshes.
  onChange?: (projectId: string) => void
  delay?: number // ms before the panel is told (default 4 s)
  saveDelay?: number // ms before a change is written to disk (default 30 s)
}

const safeName = (id: string) => id.replace(/[^a-zA-Z0-9._-]/g, '_')

export class ProjectCostTracker {
  private ledgers = new Map<string, LedgerIndex>()
  private dirty = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private dir: string | null
  private now: () => number
  private onChange?: (projectId: string) => void
  private delay: number
  private saveDelay: number
  saves = 0 // files written (for tests)

  constructor(opts: CostTrackerOptions) {
    this.dir = opts.dir
    this.now = opts.now ?? (() => Date.now())
    this.onChange = opts.onChange
    this.delay = opts.delay ?? SAVE_DELAY
    this.saveDelay = opts.saveDelay ?? DISK_DELAY
  }

  private fileFor(projectId: string): string | null {
    return this.dir ? path.join(this.dir, `${safeName(projectId)}.json`) : null
  }

  // A project's ledger: from its file, or a new one that starts tracking now.
  ledgerFor(projectId: string): LedgerIndex {
    let idx = this.ledgers.get(projectId)
    if (idx) return idx
    let ledger: CostLedger | null = null
    const file = this.fileFor(projectId)
    if (file) {
      try {
        const text = fs.readFileSync(file, 'utf8')
        ledger = parseLedger(text, projectId)
        this.sizes.set(projectId, text.length)
      } catch {
        ledger = null // none yet (or unreadable: start again, the transcripts are still there)
      }
    }
    idx = indexLedger(ledger ?? emptyLedger(projectId, this.now()))
    this.ledgers.set(projectId, idx)
    if (!ledger) this.touch(projectId) // a new ledger records when tracking began
    return idx
  }

  // ---- Saving ----
  // The open panel hears about a change `delay` after it (as before); the file is
  // written at most every `saveDelay`, off the main thread. Every transcript scan
  // moves the read positions, so a busy project's ledger (several MB) used to be
  // rewritten every few seconds on the main thread (code audit 2026-10-22). A
  // crash loses at most `saveDelay` of progress, and that is read again from the
  // transcripts (rows and positions are saved together, so nothing counts twice).

  private unsaved = new Map<string, number>() // changed since last written: when it is due on disk (Date.now ms)
  private sizes = new Map<string, number>() // each ledger's size as last read or written (chars), for diskDelayFor
  private diskTimer: NodeJS.Timeout | null = null
  private diskTimerAt = 0
  private generation = new Map<string, number>() // a newer write (or a flush) makes an older one's rename stale
  private writes = new Map<string, Promise<void>>() // each ledger's writes, one after another

  // `urgent`: what changed can't be read again from a transcript (helper usage): due within saveDelay whatever its size.
  private touch(projectId: string, urgent = false): void {
    this.dirty.add(projectId)
    this.due(projectId, urgent ? this.saveDelay : diskDelayFor(this.sizes.get(projectId) ?? 0, this.saveDelay))
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.notify()
    }, this.delay)
    this.timer.unref?.()
  }

  // Marks a ledger unsaved, due within `ms` (an earlier due time stands).
  private due(id: string, ms: number): void {
    const at = Date.now() + ms
    const was = this.unsaved.get(id)
    this.unsaved.set(id, was === undefined ? at : Math.min(was, at))
    this.saveSoon()
  }

  private notify(): void {
    const ids = [...this.dirty]
    this.dirty.clear()
    for (const id of ids) {
      try {
        this.onChange?.(id)
      } catch {
        // The panel is optional.
      }
    }
  }

  // One timer, set for the earliest ledger due.
  private saveSoon(): void {
    if (!this.dir || !this.unsaved.size) return
    const first = Math.min(...this.unsaved.values())
    if (this.diskTimer && this.diskTimerAt <= first) return
    if (this.diskTimer) clearTimeout(this.diskTimer)
    this.diskTimerAt = first
    this.diskTimer = setTimeout(() => {
      this.diskTimer = null
      this.writeUnsaved()
    }, Math.max(0, first - Date.now()))
    this.diskTimer.unref?.()
  }

  private bump(id: string): number {
    const g = (this.generation.get(id) ?? 0) + 1
    this.generation.set(id, g)
    return g
  }

  // The JSON is made now (the ledger as it is); the file is written off the main
  // thread to a temporary file, then renamed over the old one.
  private writeUnsaved(): void {
    const now = Date.now() + 50 // a timer may fire a hair early
    const ids = [...this.unsaved].filter(([, at]) => at <= now).map(([id]) => id)
    for (const id of ids) this.unsaved.delete(id)
    for (const id of ids) {
      const idx = this.ledgers.get(id)
      const file = this.fileFor(id)
      if (!idx || !file) continue
      const json = serializeLedger(idx.ledger)
      this.sizes.set(id, json.length)
      const gen = this.bump(id)
      const write = async (): Promise<void> => {
        if (this.generation.get(id) !== gen) return // flushed or forgotten meanwhile
        const tmp = `${file}.${process.pid}.${gen}.tmp`
        try {
          await fs.promises.mkdir(path.dirname(file), { recursive: true })
          meterWrite(file, json)
          await fs.promises.writeFile(tmp, json)
          // Checked and renamed in one go on the main thread: a flush can't land in between.
          if (this.generation.get(id) === gen) {
            atomicRenameSync(tmp, file)
            this.saves++
          } else await fs.promises.rm(tmp, { force: true })
        } catch {
          void fs.promises.rm(tmp, { force: true }).catch(() => {})
          if (this.generation.get(id) === gen) this.due(id, this.saveDelay * 2) // kept in memory; written again a little later
        }
      }
      const chain = (this.writes.get(id) ?? Promise.resolve()).then(write)
      this.writes.set(id, chain)
      void chain.then(() => {
        if (this.writes.get(id) === chain) this.writes.delete(id)
      })
    }
    this.saveSoon() // the ones not due yet
  }

  // Write every ledger not yet on disk now, and tell the panel. Used on quit
  // (and by tests): straight to disk, so nothing waiting is lost.
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.diskTimer) {
      clearTimeout(this.diskTimer)
      this.diskTimer = null
    }
    // Writes still under way leave the file to this one.
    for (const id of this.writes.keys()) this.bump(id)
    const ids = [...this.unsaved.keys()]
    this.unsaved.clear()
    for (const id of ids) {
      const idx = this.ledgers.get(id)
      const file = this.fileFor(id)
      if (!idx || !file) continue
      this.bump(id)
      try {
        const json = serializeLedger(idx.ledger)
        this.sizes.set(id, json.length)
        writeFileAtomicSync(file, json)
        this.saves++
      } catch {
        this.unsaved.set(id, Date.now() + this.saveDelay) // kept in memory; written again a little later
      }
    }
    this.notify()
    this.saveSoon()
  }

  // ---- The transcript scan ----

  // One account's listener. `projects` is read on every scan, so a project added
  // later is picked up (its transcripts are read from the start).
  listener(projectsDir: string, projects: () => CostProject[]): TranscriptListener {
    let bySlug = new Map<string, string>()
    const where = (file: string): { projectId: string; rel: string } | null => {
      const rel = path.relative(projectsDir, file)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
      const projectId = bySlug.get(rel.split(/[\\/]/)[0])
      return projectId ? { projectId, rel } : null
    }
    return {
      listed: (files: Map<string, FileInfo>) => {
        bySlug = new Map(projects().map((p) => [projectSlug(p.path), p.id]))
        // Forget read positions of transcripts Claude Code has deleted (their rows stay).
        for (const id of new Set(bySlug.values())) {
          const ledger = this.ledgerFor(id).ledger
          let changed = false
          for (const f of Object.keys(ledger.files)) {
            if (f.startsWith(projectsDir) && !files.has(f)) {
              delete ledger.files[f]
              changed = true
            }
          }
          if (changed) this.touch(id)
        }
      },
      wants: (file) => !!where(file),
      position: (file) => {
        const w = where(file)
        const at = w && this.ledgerFor(w.projectId).ledger.files[file]
        return { offset: at?.[0] ?? 0, skipping: !!at?.[1] }
      },
      rewind: (file) => {
        const w = where(file)
        if (w) {
          this.ledgerFor(w.projectId).ledger.files[file] = [0, 0] // replaced or cut short: read again (repeats are ignored)
          this.touch(w.projectId)
        }
      },
      message: (file, msg: MessageUsage) => {
        const w = where(file)
        if (!w) return
        const idx = this.ledgerFor(w.projectId)
        const source = sourceOfFile(w.rel, msg.sidechain)
        if (!source) return
        // A conversation that started workers is an orchestrator's.
        const parts = source.split(':')
        if (parts[0] === 'w' && !idx.ledger.orchestrators.includes(parts[1])) idx.ledger.orchestrators.push(parts[1])
        if (addUsage(idx, msg, source)) this.touch(w.projectId)
      },
      moved: (file, position) => {
        const w = where(file)
        if (!w) return
        const ledger = this.ledgerFor(w.projectId).ledger
        ledger.files[file] = [position.offset, position.skipping ? 1 : 0]
        this.touch(w.projectId)
      }
    }
  }

  // ---- Usage that leaves no transcript ----

  // A helper call (next steps review, prompt engineer, ...) reported its token
  // counts in the SDK's result (modelUsage). `id` makes a repeat harmless.
  recordHelper(projectId: string, kind: string, modelUsage: Record<string, unknown> | undefined, id: string, time = this.now()): boolean {
    if (!modelUsage) return false
    const idx = this.ledgerFor(projectId)
    let changed = false
    for (const [model, usage] of Object.entries(modelUsage)) {
      const c = countsFromModelUsage(usage)
      if (c.input + c.output + c.cacheRead + c.cacheWrite5m === 0) continue
      if (addUsage(idx, { ...c, id: `h:${id}:${model}`, model, time, fast: false }, `h:${kind}`)) changed = true
    }
    if (changed) this.touch(projectId, true)
    return changed
  }

  // What Evani.App knows about the project's workers and App Studio sessions.
  noteNames(projectId: string, names: { agents?: Record<string, [string, string]>; studio?: string[]; threads?: Record<string, string> }): void {
    const ledger = this.ledgerFor(projectId).ledger
    let changed = false
    for (const [id, v] of Object.entries(names.agents ?? {})) {
      const old = ledger.agents[id]
      if (!old || old[0] !== v[0] || old[1] !== v[1]) {
        ledger.agents[id] = v
        changed = true
      }
    }
    const knownStudio = new Set(ledger.studio)
    for (const s of names.studio ?? []) {
      if (!knownStudio.has(s)) {
        ledger.studio.push(s)
        knownStudio.add(s)
        changed = true
      }
    }
    // Which workers carry on one thread (kept, so a thread stays whole after its runs are gone).
    for (const [id, root] of Object.entries(names.threads ?? {})) {
      if (ledger.threads?.[id] !== root) {
        ledger.threads ??= Object.create(null) as Record<string, string>
        ledger.threads[id] = root
        changed = true
      }
    }
    if (changed) this.touch(projectId)
  }

  report(projectId: string, current?: { sessionId?: string }): CostReport {
    const ledger = this.ledgerFor(projectId).ledger
    const names: CostNames = {
      agents: ledger.agents,
      orchestrators: ledger.orchestrators,
      studio: ledger.studio,
      currentOrchestrator: current?.sessionId,
      threads: ledger.threads
    }
    return buildCostReport(ledger, names, this.now())
  }

  reportPaced(projectId: string, current?: { sessionId?: string }): Promise<CostReport> {
    const { ledger } = this.ledgerFor(projectId)
    const names: CostNames = {
      agents: { ...ledger.agents },
      studio: ledger.studio,
      orchestrators: ledger.orchestrators,
      currentOrchestrator: current?.sessionId,
      threads: { ...ledger.threads }
    }
    return runPaced(costReportSteps(ledger, names, this.now()), 6)
  }

  // Drop a project's ledger (the project was removed).
  forget(projectId: string): void {
    this.ledgers.delete(projectId)
    this.dirty.delete(projectId)
    this.unsaved.delete(projectId)
    this.sizes.delete(projectId)
    this.bump(projectId) // a write under way doesn't bring the file back
    const file = this.fileFor(projectId)
    if (file) fs.rmSync(file, { force: true })
  }
}
