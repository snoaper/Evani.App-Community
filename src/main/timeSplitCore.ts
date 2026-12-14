// "Where time goes" storage (the split itself: src/shared/timeSplit.ts). Electron-free; the main
// side (timeSplit.ts) gives it `<userData>/time-split`. Only this folder is ever read or written:
//   YYYY-MM-DD.jsonl   jobs that ended that day (local date), one JSON line each; numbers, tool and
//                      model names only, never content
//   open.json          the jobs still running (rewritten now and then and on quit), so a restart
//                      mid-job carries a worker on and closes a cut-off turn
//   names.json         project id -> project name, so scripts/where-time-goes-report.mjs reads this
//                      folder only
// Day files older than KEEP_DAYS (30) are deleted. tests/timeSplit.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { cleanJob, KEEP_DAYS, summaryOf, type JobRecord, type JobSummary } from '../shared/timeSplit'

const DAY_FILE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/
const MAX_LINE = 400_000 // a damaged or runaway line is skipped
const DAY_MS = 86400_000

export const dayName = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`
}

const dayStart = (name: string): number | null => {
  const m = DAY_FILE.exec(name)
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null
}

export interface TimeStore {
  append(job: JobRecord): void
  saveOpen(snap: { alive: number; jobs: JobRecord[] }): void
  saveNames(names: Record<string, string>): void // project id -> name, for the baseline report script
  loadOpen(): { alive?: number; jobs?: unknown[] } | null
  prune(): number // day files deleted
  summaries(): JobSummary[] // the last KEEP_DAYS days, oldest first (lazy store: what is read in so far, see prime)
  /** Lazy store: reads the day files into the index off the main thread, in short slices (see createTimeStore). */
  prime(): Promise<void>
  /** Whether the index is complete (always true for a store that isn't lazy once summaries() has read it). */
  ready(): boolean
  /** Lazy store: heard once, when the index is complete. */
  onReady(fn: () => void): void
  job(id: string, hint?: number): JobRecord | null
  jobsOf(project: string, runs: readonly string[]): JobRecord[]
  dir: string
}

// The first read of the last 30 days' day files held the main thread (one readFileSync and one JSON.parse per job over
// every file, in one go: the first thread-times request after a start). A lazy store (the app's) never does that on a
// request: summaries() answers with what is in the index so far and the index is built by prime(), reading each file
// off the main thread and parsing in slices of at most SLICE_MS before a turn of the event loop. Jobs closed while it
// loads are kept apart and joined at its end (one that was read from its file as well is counted once). A store that
// isn't lazy (the report script, tests) reads at once on the first summaries(), as before.
const SLICE_MS = 6

export function createTimeStore(o: { dir: string; now: () => number; keepDays?: number; lazy?: boolean }): TimeStore {
  const keep = o.keepDays ?? KEEP_DAYS
  let index: JobSummary[] | null = null
  let loading: Promise<void> | null = null
  let appendedWhileLoading: JobSummary[] = []
  const readyListeners: (() => void)[] = []

  const ensureDir = () => fs.mkdirSync(o.dir, { recursive: true })
  const cutoff = () => {
    const d = new Date(o.now())
    d.setHours(0, 0, 0, 0)
    return d.getTime() - (keep - 1) * DAY_MS
  }
  const dayFiles = (): { name: string; start: number }[] => {
    let names: string[] = []
    try {
      names = fs.readdirSync(o.dir)
    } catch {
      return []
    }
    return names
      .map((name) => ({ name, start: dayStart(name) }))
      .filter((f): f is { name: string; start: number } => f.start !== null)
      .sort((a, b) => a.start - b.start)
  }
  const readDay = (name: string): JobRecord[] => {
    let text = ''
    try {
      text = fs.readFileSync(path.join(o.dir, name), 'utf8')
    } catch {
      return []
    }
    const out: JobRecord[] = []
    for (const line of text.split('\n')) {
      if (!line.trim() || line.length > MAX_LINE) continue
      try {
        const j = cleanJob(JSON.parse(line))
        if (j) out.push(j)
      } catch {
        // a half-written line (power cut): skipped
      }
    }
    return out
  }

  const store: TimeStore = {
    dir: o.dir,
    append(job) {
      ensureDir()
      fs.appendFileSync(path.join(o.dir, dayName(job.end ?? job.start)), JSON.stringify(job) + '\n')
      if (index) index.push(summaryOf(job))
    },
    saveOpen(snap) {
      ensureDir()
      const file = path.join(o.dir, 'open.json')
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(snap))
      fs.renameSync(tmp, file)
    },
    saveNames(names) {
      ensureDir()
      const file = path.join(o.dir, 'names.json')
      const text = JSON.stringify(names)
      try {
        if (fs.readFileSync(file, 'utf8') === text) return
      } catch {
        // not there yet
      }
      fs.writeFileSync(file, text)
    },
    loadOpen() {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(o.dir, 'open.json'), 'utf8'))
        return raw && typeof raw === 'object' ? raw : null
      } catch {
        return null
      }
    },
    prune() {
      const before = cutoff()
      let n = 0
      for (const f of dayFiles()) {
        if (f.start >= before) continue
        try {
          fs.rmSync(path.join(o.dir, f.name), { force: true })
          n++
        } catch {
          // in use: next time
        }
      }
      if (index) index = index.filter((j) => (j.end ?? j.start) >= before)
      return n
    },
    summaries() {
      const before = cutoff()
      if (!index) {
        if (o.lazy) {
          void store.prime()
          return appendedWhileLoading.filter((j) => (j.end ?? j.start) >= before)
        }
        index = []
        for (const f of dayFiles()) if (f.start >= before) for (const j of readDay(f.name)) index.push(summaryOf(j))
      }
      return index.filter((j) => (j.end ?? j.start) >= before)
    },
    ready: () => index !== null,
    onReady(fn) {
      if (index) fn()
      else readyListeners.push(fn)
    },
    prime() {
      if (index) return Promise.resolve()
      loading ??= (async () => {
        const before = cutoff()
        const acc: JobSummary[] = []
        let sliceStart = performance.now()
        const yieldNow = async (): Promise<void> => {
          if (performance.now() - sliceStart < SLICE_MS) return
          await new Promise<void>((resolve) => setImmediate(resolve))
          sliceStart = performance.now()
        }
        let names: string[] = []
        try {
          names = await fs.promises.readdir(o.dir)
        } catch {
          // no folder yet
        }
        const days = names
          .map((name) => ({ name, start: dayStart(name) }))
          .filter((f): f is { name: string; start: number } => f.start !== null && f.start >= before)
          .sort((a, b) => a.start - b.start)
        for (const f of days) {
          let text = ''
          try {
            text = await fs.promises.readFile(path.join(o.dir, f.name), 'utf8')
          } catch {
            continue
          }
          sliceStart = performance.now()
          for (const line of text.split('\n')) {
            if (line.trim() && line.length <= MAX_LINE) {
              try {
                const j = cleanJob(JSON.parse(line))
                if (j) acc.push(summaryOf(j))
              } catch {
                // a half-written line (power cut): skipped
              }
            }
            await yieldNow()
          }
        }
        const seen = new Set(acc.map((j) => j.id))
        index = [...acc, ...appendedWhileLoading.filter((j) => !seen.has(j.id))]
        appendedWhileLoading = []
        for (const fn of readyListeners.splice(0)) {
          try { fn() } catch { /* a listener's problem is its own */ }
        }
      })().catch(() => {
        // Not readable at all: the next summaries() tries again.
        loading = null
      })
      return loading
    },
    job(id, hint) {
      // Its day first (the end time it was listed with), then the rest, newest first.
      const files = dayFiles().reverse()
      const first = hint !== undefined ? dayName(hint) : null
      const order = first ? [...files.filter((f) => f.name === first), ...files.filter((f) => f.name !== first)] : files
      for (const f of order) {
        const j = readDay(f.name).find((x) => x.id === id)
        if (j) return j
      }
      return null
    },
    jobsOf(project, runs) {
      const want = new Set(runs)
      const days = new Set(
        store
          .summaries()
          .filter((j) => j.project === project && want.has(j.run))
          .map((j) => dayName(j.end ?? j.start))
      )
      const out: JobRecord[] = []
      for (const name of days) for (const j of readDay(name)) if (j.project === project && want.has(j.run)) out.push(j)
      return out.sort((a, b) => a.start - b.start)
    }
  }
  return store
}
