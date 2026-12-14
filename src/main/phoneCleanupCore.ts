// The PC's side of the phone's Clean Up tab (src/shared/phoneCleanup.ts): one run at a time, the last CLEANUP_MAX_RUNS
// kept newest first in the data folder, and each run's report of what it removed. The run itself is only ever the
// PC's own Disk Clean Up engine (diskClean.ts phoneCleanup: the Check of every project, removing what its rules let go):
// this file never touches a file, a path or a rule. It is given nothing by the phone but the call itself.
// Pure: no Electron. The wiring is in remote.ts.

import { CLEANUP_MAX_RUNS, CLEANUP_WORDS, cleanupReport, cleanupRunSchema, cleanupViewSchema, type CleanupOutcome, type CleanupRun, type CleanupView } from '../shared/phoneCleanup'

export interface CleanupEngine {
  busy(): boolean // a check or clean-up of every project is going on the PC already (its own tab's, or this one's)
  run(): Promise<CleanupOutcome>
}

export interface PhoneCleanupDeps {
  engine: () => CleanupEngine | null // null: Disk Clean Up hasn't started yet on the PC
  now: () => number
  newId: () => string
  load: () => unknown // the saved runs, as written by save
  save: (runs: CleanupRun[]) => void
  changed?: (view: CleanupView) => void // tell connected phones
  refuse: (why: string) => never
  mask?: (text: string) => string // a failure's words, with paths and key shapes masked
  log?: (line: string) => void
}

export function createPhoneCleanup(d: PhoneCleanupDeps) {
  let runs: CleanupRun[] = []
  try {
    const raw = d.load()
    const list = Array.isArray(raw) ? raw : []
    for (const r of list) {
      const ok = cleanupRunSchema.safeParse(r)
      if (!ok.success) continue
      // A run still marked running was cut off by Evani.App closing: it can't be going now.
      runs.push(ok.data.state === 'running' ? { ...ok.data, state: 'failed', endedAt: ok.data.startedAt, error: CLEANUP_WORDS.closed } : ok.data)
    }
    runs = runs.sort((a, b) => b.startedAt - a.startedAt).slice(0, CLEANUP_MAX_RUNS)
  } catch {
    runs = []
  }
  let going: Promise<void> | null = null

  const busy = (): boolean => {
    if (going) return true
    try {
      return !!d.engine()?.busy()
    } catch {
      return false
    }
  }
  const view = (): CleanupView => cleanupViewSchema.parse({ busy: busy(), runs })
  const keep = (): void => {
    runs = runs.slice(0, CLEANUP_MAX_RUNS)
    try {
      d.save(runs)
    } catch (e) {
      d.log?.(`phone clean-up: couldn't save its runs (${(e as Error)?.message ?? e})`)
    }
    try {
      d.changed?.(view())
    } catch {
      // Telling the phones is a courtesy: the next status call has it.
    }
  }
  const finish = (id: string, patch: Partial<CleanupRun>): void => {
    runs = runs.map((r) => (r.id === id ? cleanupRunSchema.parse({ ...r, ...patch, endedAt: d.now() }) : r))
    keep()
  }

  return {
    status: view,

    // Start one run, or refuse: a run already going (this one's), or the PC already checking or cleaning its disk.
    // Answers at once with the run marked running; its report follows when it ends (changed, and the next status).
    start(): CleanupView {
      if (going) return d.refuse(CLEANUP_WORDS.running)
      const engine = d.engine()
      if (!engine) return d.refuse(CLEANUP_WORDS.notReady)
      if (engine.busy()) return d.refuse(CLEANUP_WORDS.pcBusy)
      const run: CleanupRun = { id: d.newId(), startedAt: d.now(), state: 'running', items: [], more: 0, count: 0, freed: 0, left: 0 }
      cleanupRunSchema.parse(run)
      runs = [run, ...runs]
      d.log?.('phone clean-up: started from the paired phone')
      // (Set before the engine is called, so a second start in the same moment is refused.)
      let release: () => void = () => {}
      going = new Promise<void>((r) => (release = r))
      void Promise.resolve()
        .then(() => engine.run())
        .then(
          (o) => {
            const report = cleanupReport(o)
            finish(run.id, { state: 'done', ...report })
            d.log?.(`phone clean-up: done: removed ${report.count} item(s), freed ${report.freed} bytes, left ${report.left}`)
          },
          (e) => {
            const words = String((e as Error)?.message || 'Something went wrong.')
            const error = (d.mask ? d.mask(words) : words).slice(0, 400)
            finish(run.id, { state: 'failed', error })
            d.log?.(`phone clean-up: failed (${error})`)
          }
        )
        .finally(() => {
          going = null
          release()
          keep()
        })
      keep()
      return view()
    },

    // Tests: wait for the run that is going.
    settled: (): Promise<void> => going ?? Promise.resolve()
  }
}

export type PhoneCleanup = ReturnType<typeof createPhoneCleanup>
