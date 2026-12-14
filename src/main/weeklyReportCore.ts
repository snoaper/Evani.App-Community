// The files behind the weekly "how we'll know" report and the switch-on review (Stage 5 S8): read from Evani.App's data
// folder, never changed (the report itself is the only thing written, to logs/how-we-know/). Electron-free, so the
// running app (src/main/weeklyReport.ts) and the review script (scripts/job-switch-readiness.mjs, reading the
// installed app's folder read-only) read the same things the same way.
//
//   jobs/<project>/<job>/job.json, timeline.jsonl   the records and their timelines (with the store's set-aside files)
//   jobs/<project>/shadow.json                      each project's latest comparison report
//   logs/job-shadow.jsonl, logs/tools-shadow.jsonl  the comparison logs (job numbers, fixed labels and counts only)
//   logs/switches.log                               each start's switch modes, and each trip
//   logs/health.log (.1, .2)                        the switches' own watch entries (jobs-*)
//
// Tests: tests/weeklyReport.test.mjs, tests/jobSwitchOn.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import type { Job, TimelineEntry } from '../shared/jobCore'
import { lastFinishedWeek, WEEK_MS, weeklyReport, weeklyWords, type ResumeRows, type WeekInputs, type WeekJob, type WeeklyAnswer, type WeeklyMode, type WeeklyReport } from '../shared/weeklyReport'
import { parseSwitchesLog, type ReadinessInputs, type SwitchClock } from '../shared/jobSwitchOn'
import { writeFileAtomicSync } from './atomicWriteCore'

// A log bigger than this is read from its end (the newest lines are the ones a week needs).
const MAX_LOG_BYTES = 64 * 1024 * 1024

function readText(file: string, maxBytes = MAX_LOG_BYTES): string {
  try {
    const st = fs.statSync(file)
    if (st.size <= maxBytes) return fs.readFileSync(file, 'utf8')
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes)
      const text = buf.toString('utf8')
      return text.slice(text.indexOf('\n') + 1) // the first line is cut
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function readJsonLines(file: string): { lines: Record<string, unknown>[]; bad: number } {
  const lines: Record<string, unknown>[] = []
  let bad = 0
  for (const raw of readText(file).split('\n')) {
    const t = raw.trim()
    if (!t) continue
    try {
      const o = JSON.parse(t)
      if (o && typeof o === 'object' && !Array.isArray(o)) lines.push(o)
      else bad++
    } catch {
      bad++
    }
  }
  return { lines, bad }
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
const dirs = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
}

// Every job's record; the timelines of those touched since `since` (an older job can't have an entry in the window).
export function readJobs(dataDir: string, since: number): { jobs: WeekJob[]; problems: string[] } {
  const root = path.join(dataDir, 'jobs')
  const jobs: WeekJob[] = []
  const problems: string[] = []
  for (const projectId of dirs(root)) {
    for (const jobDir of dirs(path.join(root, projectId))) {
      const dir = path.join(root, projectId, jobDir)
      const job = readJson(path.join(dir, 'job.json')) as Job | null
      if (!job || typeof job !== 'object' || typeof job.no !== 'number') {
        if (fs.existsSync(path.join(dir, 'timeline.jsonl'))) problems.push(`${projectId.slice(0, 8)}/${jobDir}: its record couldn't be read`)
        continue
      }
      if (!(job.updatedAt >= since)) {
        jobs.push({ projectId, job, timeline: [] })
        continue
      }
      const { lines, bad } = readJsonLines(path.join(dir, 'timeline.jsonl'))
      const own: string[] = []
      if (bad) own.push(`${bad} unreadable timeline line${bad === 1 ? '' : 's'}`)
      try {
        for (const n of fs.readdirSync(dir)) {
          if (!/^(timeline\.jsonl\.cut-|job\.json\.unreadable-|timeline\.jsonl\.unreadable-)/.test(n)) continue
          if (fs.statSync(path.join(dir, n)).mtimeMs >= since) own.push(n.startsWith('timeline.jsonl.cut-') ? 'a cut-off timeline line was set aside' : 'an unreadable file was kept aside')
        }
      } catch {
        // Nothing set aside.
      }
      jobs.push({ projectId, job, timeline: lines as unknown as TimelineEntry[], ...(own.length ? { problems: own } : {}) })
    }
  }
  return { jobs, problems }
}

// The same, without holding the app up: files read asynchronously, a pause for other work every few milliseconds.
export async function readJobsAsync(dataDir: string, since: number, sliceMs = 8): Promise<{ jobs: WeekJob[]; problems: string[] }> {
  const root = path.join(dataDir, 'jobs')
  const jobs: WeekJob[] = []
  const problems: string[] = []
  const fsp = fs.promises
  const list = async (dir: string): Promise<string[]> => {
    try {
      return (await fsp.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      return []
    }
  }
  const json = async (file: string): Promise<unknown> => {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'))
    } catch {
      return null
    }
  }
  let slice = performance.now()
  for (const projectId of await list(root)) {
    for (const jobDir of await list(path.join(root, projectId))) {
      if (performance.now() - slice > sliceMs) {
        await new Promise((r) => setImmediate(r))
        slice = performance.now()
      }
      const dir = path.join(root, projectId, jobDir)
      const job = (await json(path.join(dir, 'job.json'))) as Job | null
      if (!job || typeof job !== 'object' || typeof job.no !== 'number') {
        if (fs.existsSync(path.join(dir, 'timeline.jsonl'))) problems.push(`${projectId.slice(0, 8)}/${jobDir}: its record couldn't be read`)
        continue
      }
      if (!(job.updatedAt >= since)) {
        jobs.push({ projectId, job, timeline: [] })
        continue
      }
      let text = ''
      try {
        text = await fsp.readFile(path.join(dir, 'timeline.jsonl'), 'utf8')
      } catch {
        // No timeline.
      }
      const timeline: TimelineEntry[] = []
      let bad = 0
      for (const raw of text.split('\n')) {
        if (!raw.trim()) continue
        try {
          timeline.push(JSON.parse(raw))
        } catch {
          bad++
        }
      }
      const own: string[] = []
      if (bad) own.push(`${bad} unreadable timeline line${bad === 1 ? '' : 's'}`)
      try {
        for (const n of await fsp.readdir(dir)) {
          if (!/^(timeline\.jsonl\.cut-|job\.json\.unreadable-|timeline\.jsonl\.unreadable-)/.test(n)) continue
          if ((await fsp.stat(path.join(dir, n))).mtimeMs >= since) own.push(n.startsWith('timeline.jsonl.cut-') ? 'a cut-off timeline line was set aside' : 'an unreadable file was kept aside')
        }
      } catch {
        // Nothing set aside.
      }
      jobs.push({ projectId, job, timeline, ...(own.length ? { problems: own } : {}) })
    }
  }
  return { jobs, problems }
}

export function readShadows(dataDir: string): Record<string, unknown>[] {
  const root = path.join(dataDir, 'jobs')
  const out: Record<string, unknown>[] = []
  for (const projectId of dirs(root)) {
    const s = readJson(path.join(root, projectId, 'shadow.json'))
    if (s && typeof s === 'object') out.push({ projectId, ...(s as Record<string, unknown>) })
  }
  return out
}

const resumeOf = (shadows: readonly Record<string, unknown>[]): ResumeRows[] =>
  shadows
    .filter((s) => s.resume && typeof s.resume === 'object')
    .map((s) => ({ projectId: String(s.projectId), at: typeof s.at === 'number' ? s.at : 0, rows: ((s.resume as { rows?: ResumeRows['rows'] }).rows ?? []).filter((r) => r && typeof r === 'object') }))

export function readWeekInputs(dataDir: string, from: number, to: number): WeekInputs {
  const { jobs, problems } = readJobs(dataDir, from)
  const shadow = readJsonLines(path.join(dataDir, 'logs', 'job-shadow.jsonl'))
  const tools = readJsonLines(path.join(dataDir, 'logs', 'tools-shadow.jsonl'))
  if (shadow.bad) problems.push(`${shadow.bad} unreadable comparison-log lines`)
  return { from, to, jobs, shadowLines: shadow.lines, toolsLines: tools.lines, resume: resumeOf(readShadows(dataDir)), problems }
}

// The switches' own watch entries in the health log: "<ISO> jobs-… {json}".
export function readHealth(dataDir: string, since: number): ReadinessInputs['health'] {
  const out: ReadinessInputs['health'] = []
  for (const name of ['health.2.log', 'health.1.log', 'health.log']) {
    for (const raw of readText(path.join(dataDir, 'logs', name)).split('\n')) {
      const m = /^(\S+) (jobs-[a-z-]+) (\{.*\})\s*$/.exec(raw)
      if (!m) continue
      const at = Date.parse(m[1])
      if (!(at >= since)) continue
      let data: Record<string, unknown> = {}
      try {
        data = JSON.parse(m[3])
      } catch {
        // The kind and time are enough.
      }
      out.push({ at, kind: m[2], data })
    }
  }
  return out
}

// The weekly reports written (logs/how-we-know/<from>.json), oldest first.
export const weeklyDir = (dataDir: string): string => path.join(dataDir, 'logs', 'how-we-know')
export function writtenReports(dataDir: string): { file: string; from: number }[] {
  try {
    return fs
      .readdirSync(weeklyDir(dataDir))
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n))
      .map((n) => ({ file: path.join(weeklyDir(dataDir), n), from: Date.parse(`${n.slice(0, 10)}T00:00:00Z`) }))
      .sort((a, b) => a.from - b.from)
  } catch {
    return []
  }
}
export function latestReport(dataDir: string): WeeklyReport | null {
  const w = writtenReports(dataDir)
  const r = w.length ? (readJson(w[w.length - 1].file) as WeeklyReport | null) : null
  return r && typeof r === 'object' && Array.isArray(r.measures) ? r : null
}

// The finished week still without its report, if any (only the last one: an older missed week is counted on request).
export function dueWeek(dataDir: string, now: number): { from: number; to: number } | null {
  const w = lastFinishedWeek(now)
  return writtenReports(dataDir).some((r) => r.from === w.from) ? null : w
}

export async function readWeekInputsAsync(dataDir: string, from: number, to: number): Promise<WeekInputs> {
  const { jobs, problems } = await readJobsAsync(dataDir, from)
  const shadow = readJsonLines(path.join(dataDir, 'logs', 'job-shadow.jsonl'))
  const tools = readJsonLines(path.join(dataDir, 'logs', 'tools-shadow.jsonl'))
  if (shadow.bad) problems.push(`${shadow.bad} unreadable comparison-log lines`)
  return { from, to, jobs, shadowLines: shadow.lines, toolsLines: tools.lines, resume: resumeOf(readShadows(dataDir)), problems }
}

// Counts the week and writes it: the report (JSON) and its plain page (Markdown), each written whole.
export async function writeWeek(dataDir: string, from: number, to: number, now: number): Promise<WeeklyReport> {
  const report = weeklyReport(await readWeekInputsAsync(dataDir, from, to), now)
  const base = path.join(weeklyDir(dataDir), new Date(from).toISOString().slice(0, 10))
  fs.mkdirSync(weeklyDir(dataDir), { recursive: true })
  writeFileAtomicSync(`${base}.json`, JSON.stringify(report, null, 2))
  writeFileAtomicSync(`${base}.md`, weeklyWords(report))
  return report
}

// Everything the switch-on review reads. `clocks`: the recorded restarts of a switch's week (switch-clocks.json).
export function readReadinessInputs(dataDir: string, now: number, clocks: SwitchClock[] = [], since = now - 30 * 24 * 60 * 60 * 1000): ReadinessInputs {
  const { starts, trips } = parseSwitchesLog(readText(path.join(dataDir, 'logs', 'switches.log')))
  const shadow = readJsonLines(path.join(dataDir, 'logs', 'job-shadow.jsonl'))
  const reports = writtenReports(dataDir)
  let week: { inputs: WeekInputs | null } = { inputs: null }
  return {
    now,
    starts,
    trips,
    clocks,
    shadowLines: shadow.lines,
    shadows: readShadows(dataDir),
    health: readHealth(dataDir, since),
    // The weekly measures over a switch's own window, read once over the widest window asked for.
    weeklyFor: (from, to) => {
      if (!week.inputs || week.inputs.from > from) week = { inputs: readWeekInputs(dataDir, Math.min(from, to - WEEK_MS), to) }
      return weeklyReport({ ...week.inputs!, from, to }, now)
    },
    weeklyReports: reports.length
  }
}

// ---- the desk the running app uses (src/main/weeklyReport.ts wires it) ----

export interface WeeklyDeskDeps {
  dataDir: () => string
  mode: () => WeeklyMode
  now?: () => number
  log?: (kind: string, data: Record<string, unknown>) => void
  trip?: (why: string) => void
}
// Failures in a row before the switch trips off (a report that can't be written never blocks anything else).
export const WEEKLY_MAX_FAILURES = 3

export function createWeeklyDesk(d: WeeklyDeskDeps) {
  const now = d.now ?? Date.now
  let busy = false
  let failures = 0
  return {
    // Writes the last finished week's report if it isn't written yet (shadow and on); off writes nothing.
    async pass(): Promise<WeeklyReport | null> {
      if (busy || d.mode() === 'off') return null
      const t = now()
      const due = dueWeek(d.dataDir(), t)
      if (!due) return null
      busy = true
      try {
        const r = await writeWeek(d.dataDir(), due.from, due.to, t)
        failures = 0
        d.log?.('jobs-weekly-written', { from: r.from, atZero: r.atZero, atZeroWithOn: r.atZeroWithOn, jobs: r.jobsActive })
        return r
      } catch (e) {
        failures++
        d.log?.('jobs-weekly-error', { why: String((e as Error)?.message ?? e).slice(0, 200), failures })
        if (failures >= WEEKLY_MAX_FAILURES) d.trip?.(`the weekly report couldn't be written ${failures} times in a row`)
        return null
      } finally {
        busy = false
      }
    },
    // What Settings shows (jobs:weekly): with the switch on, the latest report with each project's name and each job's
    // title from the live record; otherwise only the mode (nothing is shown).
    answer(name: (projectId: string) => string | undefined, title: (projectId: string, job: string) => string | undefined): WeeklyAnswer {
      const mode = d.mode()
      if (mode !== 'on') return { mode, report: null, names: {}, titles: {} }
      const report = latestReport(d.dataDir())
      const names: Record<string, string> = {}
      const titles: Record<string, string> = {}
      for (const m of report?.measures ?? []) {
        for (const j of [...m.jobs, ...(m.onJobs ?? [])]) {
          const n = name(j.projectId)
          if (n) names[j.projectId] = n
          const t = title(j.projectId, j.job)
          if (t) titles[`${j.projectId}|${j.job}`] = t
        }
      }
      return { mode, report, names, titles }
    }
  }
}
export type WeeklyDesk = ReturnType<typeof createWeeklyDesk>
