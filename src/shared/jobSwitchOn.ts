// Stage 5 S8 (docs/refactor/stage5-job-core.md 10.1 and S8; docs/refactor/stage5-s8-switch-on.md): the order the job
// switches go on, and the readiness review that reads each switch's shadow comparisons and says plainly whether it is
// ready to switch on. Nothing here switches anything: the one-line change that turns a switch on is the
// orchestrator's, on the evidence this gives.
//
// "Proven" (design 10.1): the step's spec checks pass, zero unexpected comparator differences over 7 days of normal
// use (and on the replayed fixtures: the tests), and the weekly report's measure for that step at zero. Added here:
//   - the 7 days count from the switch's clock: the first start of its latest unbroken run in shadow (logs/switches.log),
//     or a later restart the orchestrator recorded (docs/refactor/switch-clocks.json: after a fix to that step's code);
//   - enough was seen: at least `minSeen` real cases compared in the window (a week with no pick-ups proves nothing);
//   - a switch it builds on is on first (the order below), and the owner's OK where the step needs it (the phone screens).
//
// Pure (no Electron, no files). The files are read by src/main/weeklyReportCore.ts; the review is
// scripts/job-switch-readiness.mjs. Tests: tests/jobSwitchOn.test.mjs.

import type { MeasureId, WeeklyReport } from './weeklyReport'
import { lineProject, lineTime, WEEK_MS } from './weeklyReport'

export interface SwitchStep {
  name: string
  step: string
  what: string // plain words: what changes for the owner when it goes on
  after: readonly string[] // switches that must be on before this one
  measures: readonly MeasureId[] // the weekly report's measures this step proves
  minSeen: number // real cases compared before 7 quiet days count as proof
  owner?: string // something only the owner can give first
  oneLine: string // the change that turns it on
}

const DEFAULT_LINE = (name: string): string => `src/shared/featureFlags.ts: ${name} default 'on' (and out of SHADOW_BY_DEFAULT), with its spec ids' Today: lines turned to "meets"`

// The order (DECISIONS 2026-10-29, S8): the Stage 4 audit's ranking within design 10.4's dependencies. One switch per
// Restart & update, and the next only after the last has run a day "on" with no trip and no new unexpected difference.
export const SWITCH_ON_ORDER: readonly SwitchStep[] = [
  { name: 'jobs.shadow', step: 'S0', what: 'The job record itself runs beside today’s and is compared (already running: nothing to switch on)', after: [], measures: ['timeline-gaps'], minSeen: 20, oneLine: 'none: shadow is its running mode; S8 removes the switch' },
  { name: 'jobs.binding', step: 'S3', what: 'Every helper start carries its job and request, so its report always lands on the right job', after: ['jobs.shadow'], measures: ['new-copy'], minSeen: 10, oneLine: DEFAULT_LINE('jobs.binding') },
  { name: 'jobs.waits', step: 'S1', what: 'A job that waits shows “Waiting for …” and carries on by itself, never “blocked”', after: ['jobs.shadow'], measures: ['stuck-shown'], minSeen: 3, oneLine: DEFAULT_LINE('jobs.waits') },
  { name: 'jobs.readers', step: 'S2', what: 'The Threads tab, the chips, the phone and the tools all read the one job record', after: ['jobs.waits'], measures: ['views-disagree', 'stuck-shown'], minSeen: 50, oneLine: DEFAULT_LINE('jobs.readers') },
  { name: 'jobs.resume', step: 'S4', what: 'Paused or interrupted work picks up as the same job from its last checkpoint', after: ['jobs.waits', 'jobs.binding'], measures: ['new-copy'], minSeen: 3, oneLine: DEFAULT_LINE('jobs.resume') },
  { name: 'jobs.endings', step: 'S5', what: 'Evani.App decides how each job ended: Done, Done with notes, Failed or Stopped', after: ['jobs.readers', 'jobs.resume'], measures: ['stuck-shown'], minSeen: 20, oneLine: DEFAULT_LINE('jobs.endings') },
  { name: 'jobs.plans', step: 'S6', what: 'Each job shows its timeline, and its plan changes in the open with a reason', after: ['jobs.readers', 'jobs.binding'], measures: ['plan-no-reason', 'timeline-gaps'], minSeen: 5, oneLine: DEFAULT_LINE('jobs.plans') },
  { name: 'jobs.phone', step: 'S7', what: 'The phone shows the PC’s own job record, and every phone button goes to the PC', after: ['jobs.readers', 'jobs.plans'], measures: ['views-disagree'], minSeen: 10, owner: 'the phone screens on the relay updated (the owner’s OK, PHONE-020)', oneLine: DEFAULT_LINE('jobs.phone') },
  { name: 'jobs.weekly', step: 'S8', what: 'This weekly “how we’ll know” report is shown to you in Settings', after: ['jobs.shadow'], measures: [], minSeen: 1, oneLine: DEFAULT_LINE('jobs.weekly') }
]
export const JOB_SWITCHES: readonly string[] = SWITCH_ON_ORDER.map((s) => s.name)
export const stepOf = (name: string): SwitchStep | undefined => SWITCH_ON_ORDER.find((s) => s.name === name)

// ---- logs/switches.log ----

export interface SwitchStart { at: number; safeMode: boolean; modes: Record<string, { mode: string; source: string }> }
export interface SwitchTrip { at: number; name: string; why: string }
export function parseSwitchesLog(text: string): { starts: SwitchStart[]; trips: SwitchTrip[] } {
  const starts: SwitchStart[] = []
  const trips: SwitchTrip[] = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = /^(\S+)\s+(.*)$/.exec(raw.trim())
    if (!m) continue
    const at = Date.parse(m[1])
    if (!Number.isFinite(at)) continue
    let rest = m[2]
    const trip = /^\[tripped\]\s+(\S+)\s+switched itself off:\s*(.*)$/.exec(rest)
    if (trip) {
      trips.push({ at, name: trip[1], why: trip[2] })
      continue
    }
    const safeMode = rest.startsWith('[safe mode] ')
    if (safeMode) rest = rest.slice('[safe mode] '.length)
    const modes: SwitchStart['modes'] = {}
    for (const part of rest.split('; ')) {
      const f = /^([a-z]+\.[A-Za-z]+)=(off|shadow|on) \((.*)\)$/.exec(part.trim())
      if (f) modes[f[1]] = { mode: f[2], source: f[3].split(':')[0].trim() }
    }
    if (Object.keys(modes).length) starts.push({ at, safeMode, modes })
  }
  starts.sort((a, b) => a.at - b.at)
  return { starts, trips }
}

// A restart of a switch's week the orchestrator recorded (docs/refactor/switch-clocks.json), e.g. after a fix to it.
export interface SwitchClock { name: string; since: string; why: string }

export interface ClockState { mode: string; source: string; since: number | null; trippedAt: number | null; trippedWhy?: string; lastStart: number | null }
// The switch's mode now, and since when it has run without a break (shadow or on): a start with it off (or in safe
// mode), or a trip, breaks the run; a restart the orchestrator recorded moves the start later.
export function clockOf(name: string, starts: readonly SwitchStart[], trips: readonly SwitchTrip[], clocks: readonly SwitchClock[] = []): ClockState {
  const mine = trips.filter((t) => t.name === name).sort((a, b) => a.at - b.at)
  let since: number | null = null
  let mode = 'off'
  let source = 'not in the log'
  let prev = -Infinity
  for (const s of starts) {
    const m = s.modes[name]
    mode = m?.mode ?? 'off'
    source = m?.source ?? 'not in the log'
    const running = !s.safeMode && (mode === 'shadow' || mode === 'on')
    const tripped = mine.some((t) => t.at > prev && t.at <= s.at)
    if (!running) since = null
    else if (since === null || tripped) since = s.at
    prev = s.at
  }
  const lastStart = starts.length ? starts[starts.length - 1].at : null
  const lastTrip = mine[mine.length - 1]
  // A trip after the latest start: off from then on.
  if (lastTrip && lastTrip.at > (lastStart ?? -Infinity)) {
    since = null
    mode = 'off'
    source = 'tripped off'
  }
  const recorded = clocks.filter((c) => c.name === name).map((c) => Date.parse(c.since)).filter(Number.isFinite)
  if (since !== null && recorded.length) since = Math.max(since, ...recorded)
  return { mode, source, since, trippedAt: lastTrip?.at ?? null, ...(lastTrip ? { trippedWhy: lastTrip.why } : {}), lastStart }
}

// ---- what each switch's comparison saw ----

export interface Pattern { words: string; count: number; jobs: string[] }
export interface Seen {
  cases: number // real cases seen in the window (compared, or recorded live in the job records)
  now: { agree: number; expected: number; unexpected: number } | null // the latest comparison per project
  unexpected: number // differences the comparator couldn't explain, logged in the window
  unexpectedJobs: number // the jobs they were on
  toLook: number // differences its own words say to look at before it goes on (S3's "differs for another reason")
  // Expected differences kept in view with their own line (S3's starts in turns with nothing attached: startPacket.ts).
  noted?: string
  projects: number
  patterns: Pattern[] // the unexplained ones, grouped
  health: number // its unexpected-difference entries in the health log in the window
}

export interface ReadinessInputs {
  now: number
  starts: SwitchStart[]
  trips: SwitchTrip[]
  clocks: SwitchClock[]
  shadowLines: Record<string, unknown>[] // logs/job-shadow.jsonl
  shadows: Record<string, unknown>[] // jobs/<project>/shadow.json
  health: { at: number; kind: string; data: Record<string, unknown> }[]
  weekly?: WeeklyReport | null // the weekly report's measures over each switch's window (the review counts it)
  weeklyFor?: (from: number, to: number) => WeeklyReport | null
  specFails?: number | null // docs/spec/STATUS.md's FAIL count (null: not read)
  defaults?: Record<string, string> // each switch's default in this checkout (src/shared/featureFlags.ts)
  weeklyReports?: number // reports written (jobs.weekly)
}

class Grouper {
  private m = new Map<string, { count: number; jobs: Set<string> }>()
  add(words: string, job?: string, times = 1): void {
    const g = this.m.get(words) ?? { count: 0, jobs: new Set<string>() }
    g.count += times
    if (job) g.jobs.add(job)
    this.m.set(words, g)
  }
  list(): Pattern[] {
    return [...this.m].map(([words, g]) => ({ words, count: g.count, jobs: [...g.jobs].slice(0, 12) })).sort((a, b) => b.count - a.count || b.jobs.length - a.jobs.length).slice(0, 12)
  }
}

const short = (p: string): string => (p.length > 12 ? p.slice(0, 8) : p)
const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const inRange = (l: Record<string, unknown>, from: number, to: number): boolean => lineTime(l) >= from && lineTime(l) < to

// The latest count line per project in the window (count lines are written whenever the counts change).
function latestPerProject(lines: Record<string, unknown>[]): Record<string, unknown>[] {
  const m = new Map<string, Record<string, unknown>>()
  for (const l of lines) {
    const p = lineProject(l)
    const was = m.get(p)
    if (!was || lineTime(l) >= lineTime(was)) m.set(p, l)
  }
  return [...m.values()]
}
// The most unexpected differences any count line of a project held in the window.
const maxPerProject = (lines: Record<string, unknown>[], field: string): number => {
  const m = new Map<string, number>()
  for (const l of lines) m.set(lineProject(l), Math.max(m.get(lineProject(l)) ?? 0, n(l[field])))
  return [...m.values()].reduce((a, b) => a + b, 0)
}
const sum = <T>(xs: readonly T[], f: (x: T) => unknown): number => xs.reduce((a, x) => a + n(f(x)), 0)
const spec = /\([A-Z]+-\d+/

export function seenOf(name: string, i: ReadinessInputs, from: number, to: number, weekly: WeeklyReport | null = null): Seen {
  const lines = i.shadowLines.filter((l) => inRange(l, from, to))
  const shadows = i.shadows.filter((s) => n(s.at) >= from) // reports written since the window began
  const g = new Grouper()
  const healthHits = i.health.filter((h) => h.at >= from && h.at < to && h.kind === `${name.replace('.', '-')}-unexpected`)
  const health = healthHits.length
  const projects = new Set<string>()
  const jobs = new Set<string>()
  const seen = (o: Partial<Seen>): Seen => {
    // Differences its comparison no longer holds (a later report replaced them): where the health log says they were.
    if (!g.list().length) for (const h of healthHits) g.add('health-log entries whose details the comparison as it stands no longer holds', `in ${short(String(h.data.projectId ?? '?'))}`)
    return { cases: 0, now: null, unexpected: 0, toLook: 0, ...o, unexpectedJobs: jobs.size, projects: projects.size, patterns: g.list(), health }
  }
  // Row lines: one per changed difference (S0, S2, S7). The same difference is logged again at every start (the logged
  // keys live in memory), so each is counted once (the 2026-10-31 review's "34 unexpected on 7 jobs" were 7 differences).
  const rows = (pick: (l: Record<string, unknown>) => boolean, words: (l: Record<string, unknown>) => string): number => {
    let unexpected = 0
    const counted = new Set<string>()
    for (const l of lines) {
      if (!pick(l)) continue
      projects.add(lineProject(l))
      if (l.verdict !== 'unexpected') continue
      const once = `${lineProject(l)}|${String(l.view ?? '')}|${String(l.job ?? '')}|${String(l.task ?? '')}|${words(l)}`
      if (counted.has(once)) continue
      counted.add(once)
      unexpected++
      const job = typeof l.job === 'string' ? `${l.job} (${short(lineProject(l))})` : undefined
      if (job) jobs.add(job)
      g.add(words(l), job)
    }
    return unexpected
  }
  const nowOf = (part: (s: Record<string, unknown>) => Record<string, unknown> | undefined): Seen['now'] => {
    const parts = shadows.map((s) => ({ s, p: part(s) })).filter((x): x is { s: Record<string, unknown>; p: Record<string, unknown> } => !!x.p)
    for (const x of parts) projects.add(String(x.s.projectId ?? ''))
    return parts.length ? { agree: sum(parts, (x) => x.p.agree), expected: sum(parts, (x) => x.p.expected), unexpected: sum(parts, (x) => x.p.unexpected) } : null
  }
  const counts = (last: Record<string, unknown>[], agree: (s: Record<string, unknown>) => number, expected: (s: Record<string, unknown>) => number, unexpected: (s: Record<string, unknown>) => number): Seen['now'] =>
    last.length ? { agree: sum(last, agree), expected: sum(last, expected), unexpected: sum(last, unexpected) } : null
  switch (name) {
    case 'jobs.shadow': {
      const unexpected = rows((l) => !l.kind && !l.plans && typeof l.job === 'string', (l) => `today ${String(l.old)}${Array.isArray(l.oldLabels) && l.oldLabels.length ? ` (${[...new Set(l.oldLabels as string[])].join(', ')})` : ''}, record ${String(l.state)}`)
      return seen({ cases: sum(shadows, (s) => s.jobs), now: nowOf((s) => s), unexpected })
    }
    case 'jobs.readers': {
      const unexpected = rows((l) => l.kind === 'readers', (l) => `${String(l.view)}: today “${String(l.today)}”, record “${String(l.record)}”`)
      const now = nowOf((s) => s.readers as Record<string, unknown> | undefined)
      return seen({ cases: now ? now.agree + now.expected + now.unexpected : 0, now, unexpected })
    }
    case 'jobs.phone': {
      const unexpected = rows((l) => l.kind === 'phone', (l) => `${String(l.view)} ${String(l.field)}: phone “${String(l.phone)}”, PC “${String(l.pc)}”`)
      const now = nowOf((s) => s.phone as Record<string, unknown> | undefined)
      return seen({ cases: now ? now.agree + now.expected + now.unexpected : 0, now, unexpected })
    }
    case 'jobs.waits': {
      const snaps = lines.filter((l) => l.kind === 'waits')
      // Each count line holds a project's waits as they stand, so the same waits are in every line until they change:
      // a reason counts the most any one line of that project held, never the lines added up.
      const most = new Map<string, Map<string, number>>()
      for (const s of snaps) {
        projects.add(lineProject(s))
        if (n(s.unexpected) <= 0) continue
        const p = lineProject(s)
        const m = most.get(p) ?? new Map<string, number>()
        most.set(p, m)
        for (const [why, c] of Object.entries((s.byWhy as Record<string, number>) ?? {})) if (!spec.test(why)) m.set(why, Math.max(m.get(why) ?? 0, n(c)))
      }
      for (const [p, m] of most) for (const [why, c] of m) g.add(why, `in ${short(p)}`, c)
      const last = latestPerProject(snaps)
      return seen({ cases: Math.max(sum(last, (s) => s.waits), weekly?.seen?.waits ?? 0), now: counts(last, (s) => n(s.agree), (s) => n(s.expected), (s) => n(s.unexpected)), unexpected: maxPerProject(snaps, 'unexpected') })
    }
    case 'jobs.binding': {
      const snaps = lines.filter((l) => l.kind === 'binding')
      for (const s of snaps) projects.add(lineProject(s))
      const last = latestPerProject(snaps)
      for (const s of shadows) {
        const b = s.binding as { rows?: { job: string | null; verdict: string; by?: string; why?: string }[] } | undefined
        for (const r of b?.rows ?? []) if (r.verdict === 'differs' || r.verdict === 'unexpected') g.add(`${r.by ?? 'a start'}: ${r.why ?? r.verdict}`, r.job ? `${r.job} (${short(String(s.projectId))})` : `in ${short(String(s.projectId))}`)
      }
      // Starts in a turn with nothing attached (expected: the binding's fallback by id, never words), kept in view.
      const unattached = sum(last, (s) => s.unattached)
      return seen({ cases: Math.max(sum(last, (s) => s.starts), weekly?.seen?.starts ?? 0), now: counts(last, (s) => n(s.agree) + n(s.filled), (s) => n(s.byWords) + n(s.unattached), (s) => n(s.unexpected)), unexpected: maxPerProject(snaps, 'unexpected'), toLook: sum(last, (s) => s.differs), ...(unattached ? { noted: `Of the expected: ${plural(unattached, 'start')} in a turn with no request attached and no helper named, filed by the binding's fallback (the request read last, the owner's last, or a job of its own) where today's code used their words; the orchestrator names the job to choose.` } : {}) })
    }
    case 'jobs.resume': {
      const snaps = lines.filter((l) => l.kind === 'resume')
      for (const s of snaps) projects.add(lineProject(s))
      const last = latestPerProject(snaps)
      for (const s of shadows) {
        const r = s.resume as { rows?: { jobNo: number; today: string; s4: string; verdict: string }[] } | undefined
        for (const row of r?.rows ?? []) {
          if (row.verdict !== 'unexpected') continue
          const job = `J${row.jobNo} (${short(String(s.projectId))})`
          jobs.add(job)
          g.add(`today ${row.today}, S4 ${row.s4}`, job)
        }
      }
      return seen({ cases: Math.max(sum(last, (s) => n(s.agree) + n(s.expected) + n(s.unexpected)), weekly?.seen?.pickUps ?? 0), now: counts(last, (s) => n(s.agree), (s) => n(s.expected), (s) => n(s.unexpected)), unexpected: maxPerProject(snaps, 'unexpected') })
    }
    case 'jobs.endings': {
      const snaps = lines.filter((l) => l.kind === 'endings')
      for (const s of snaps) projects.add(lineProject(s))
      const last = latestPerProject(snaps)
      // Each unexpected decision by its fixed fields, from the log lines in the window (kept there since the 2026-10-31
      // review), then the latest report's; each run once.
      const decided = new Set<string>()
      const add = (p: string, run: string, today: string, s5: string): void => {
        if (decided.has(`${p}|${run}|${today}|${s5}`)) return
        decided.add(`${p}|${run}|${today}|${s5}`)
        g.add(`today “${today || 'no label'}”, decided “${s5}”`, `in ${short(p)}`)
      }
      for (const s of snaps) for (const r of (Array.isArray(s.rows) ? s.rows : []) as { run?: string; today?: string; s5?: string }[]) add(lineProject(s), String(r.run ?? ''), String(r.today ?? ''), String(r.s5 ?? ''))
      for (const s of shadows) {
        const e = s.endings as { latest?: { runId?: string; today: string; s5: string; difference: string }[] } | undefined
        for (const row of e?.latest ?? []) if (row.difference === 'unexpected') add(String(s.projectId), String(row.runId ?? ''), row.today, row.s5)
      }
      return seen({ cases: Math.max(sum(last, (s) => s.decided), weekly?.seen?.endings ?? 0), now: counts(last, (s) => n(s.same), (s) => n(s.expected), (s) => n(s.unexpected)), unexpected: maxPerProject(snaps, 'unexpected') })
    }
    case 'jobs.plans': {
      let unexpected = 0
      for (const l of lines.filter((x) => x.plans && x.kind === 'plans-unexpected')) {
        projects.add(lineProject(l))
        for (const p of (l.problems as unknown[]) ?? []) {
          unexpected++
          g.add(String(p).replace(/J\d+(·T\d+)?/g, 'J…'), `in ${short(lineProject(l))}`)
        }
      }
      const parts = shadows.map((s) => ({ s, p: s.plans as { jobs?: number; problems?: unknown[] } | undefined })).filter((x) => x.p)
      for (const x of parts) projects.add(String(x.s.projectId ?? ''))
      const problems = parts.reduce((a, x) => a + (x.p!.problems?.length ?? 0), 0)
      const all = sum(parts, (x) => x.p!.jobs)
      return seen({ cases: Math.max(all, weekly?.seen?.planChanges ?? 0), now: parts.length ? { agree: Math.max(0, all - problems), expected: 0, unexpected: problems } : null, unexpected })
    }
    case 'jobs.weekly':
      return seen({ cases: i.weeklyReports ?? 0 })
  }
  return seen({})
}

// ---- the verdict ----

export type Verdict = 'on' | 'ready' | 'proven' | 'watching' | 'needs-a-look' | 'tripped' | 'not-started'
export interface Readiness {
  name: string
  step: string
  what: string
  mode: string
  source: string
  since: number | null
  observedDays: number
  daysLeft: number
  provenAt: number | null // when the 7 days are up (if nothing unexpected turns up)
  seen: Seen
  measures: { id: MeasureId; count: number }[]
  blockers: string[]
  verdict: Verdict
  headline: string // "Ready to switch on: yes" / "not yet" / "no"
  words: string[] // what was seen, in plain words
  oneLine: string
}

const DAY = 24 * 60 * 60 * 1000
const days = (ms: number): number => Math.round((ms / DAY) * 10) / 10
const when = (t: number): string => {
  const d = new Date(t)
  return `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`
}
const plural = (k: number, w: string): string => `${k} ${w}${k === 1 ? '' : 's'}`

export function readiness(i: ReadinessInputs): Readiness[] {
  const out: Readiness[] = []
  for (const s of SWITCH_ON_ORDER) {
    const c = clockOf(s.name, i.starts, i.trips, i.clocks)
    const from = c.since ?? i.now
    const observed = c.since === null ? 0 : i.now - c.since
    const left = c.since === null ? WEEK_MS : Math.max(0, c.since + WEEK_MS - i.now)
    const weekly = c.since === null ? null : (i.weeklyFor?.(c.since, i.now) ?? i.weekly ?? null)
    const seen: Seen = c.since === null ? { cases: 0, now: null, unexpected: 0, unexpectedJobs: 0, toLook: 0, projects: 0, patterns: [], health: 0 } : seenOf(s.name, i, c.since, i.now, weekly)
    const measures = s.measures.map((id) => {
      const m = weekly?.measures.find((x) => x.id === id)
      return { id, count: m ? (m.withOn ?? m.count) : 0 }
    })
    const blockers: string[] = []
    const words: string[] = []
    let verdict: Verdict
    const def = i.defaults?.[s.name]
    if (c.mode === 'on') verdict = 'on'
    else if (c.source === 'tripped off') verdict = 'tripped'
    else if (c.since === null) verdict = 'not-started'
    else if (seen.unexpected > 0 || seen.toLook > 0 || measures.some((m) => m.count > 0)) verdict = 'needs-a-look'
    else if (left > 0 || seen.cases < s.minSeen) verdict = 'watching'
    else verdict = 'ready'

    if (verdict === 'ready') {
      const isOn = (a: string): boolean => {
        const d = clockOf(a, i.starts, i.trips, i.clocks)
        return a === 'jobs.shadow' ? d.since !== null : d.mode === 'on' // the record itself runs in shadow
      }
      const notOn = s.after.filter((a) => !isOn(a))
      if (notOn.length) blockers.push(`${notOn.join(' and ')} on first (the order)`)
      if (s.owner) blockers.push(s.owner)
      if (i.specFails) blockers.push(`the spec checks: ${plural(i.specFails, 'FAIL')} in docs/spec/STATUS.md`)
      if (blockers.length) verdict = 'proven'
    }

    // Its own comparison's differences, or only the weekly measure it shares with the switches before it.
    const ownDiffs = seen.unexpected > 0 || seen.toLook > 0
    // What was seen.
    if (verdict === 'on') words.push(`Already on (${c.source}).`)
    else if (verdict === 'tripped') words.push(`Switched itself off at ${when(c.trippedAt!)}: ${c.trippedWhy ?? 'its watch fired'}. It stays off until it is turned back on, and its 7 days start again then.`)
    else if (verdict === 'not-started') words.push(def && def !== 'off' ? `Not running in the installed app yet (its last start had it ${c.mode}); this checkout ships it as ${def}, so its 7 days start at the next Restart & update.` : `Not running (${c.mode}, ${c.source}).`)
    else {
      words.push(`In shadow since ${when(c.since!)} (${days(observed)} of 7 days).`)
      if (s.name === 'jobs.weekly') words.push(seen.cases ? `${plural(seen.cases, 'weekly report')} written.` : 'No weekly report written yet (the first is written after the first full week, Monday 00:00 UTC).')
      else {
        const now = seen.now ? ` Now: ${seen.now.agree} the same, ${seen.now.expected} different as the specification expects, ${seen.now.unexpected} unexpected.` : ''
        words.push(seen.cases ? `Seen: ${plural(seen.cases, 'real case')}${seen.projects ? ` in ${plural(seen.projects, 'project')}` : ''}.${now}` : 'Nothing real seen yet.')
        if (seen.noted) words.push(seen.noted)
      }
      if (seen.unexpected || seen.toLook) {
        const parts = [seen.unexpected ? `${seen.unexpected} unexpected${seen.unexpectedJobs ? ` on ${plural(seen.unexpectedJobs, 'job')}` : ''}` : '', seen.toLook ? `${seen.toLook} its comparison says to look at` : ''].filter(Boolean)
        words.push(`Differences to look at since its week began: ${parts.join(', ')}${seen.health ? ` (${seen.health} health-log ${seen.health === 1 ? 'entry' : 'entries'})` : ''}. The most common:`)
        for (const p of seen.patterns.slice(0, 6)) {
          const where = p.jobs.length ? (p.jobs[0].startsWith('in ') ? `, ${p.jobs.slice(0, 6).join(', ')}` : `, ${p.jobs.length > 1 ? 'jobs' : 'job'} ${p.jobs.slice(0, 6).join(', ')}${p.jobs.length > 6 ? ' …' : ''}`) : ''
          words.push(`  - ${p.words}: ${plural(p.count, 'time')}${where}`)
        }
      } else words.push('Unexpected differences: none.')
      for (const m of measures) if (m.count > 0) words.push(`The weekly report's "${m.id}" measure is at ${m.count} (target 0).`)
      if (verdict === 'watching' && left > 0) words.push(`${days(left)} days left (until ${when(c.since! + WEEK_MS)}), if nothing unexpected turns up.`)
      if (verdict === 'watching' && left === 0 && seen.cases < s.minSeen) words.push(`The 7 days are up, but too little was seen to prove it: ${seen.cases} of ${s.minSeen} cases.`)
      if (verdict === 'needs-a-look' && left > 0) words.push(ownDiffs ? `${days(left)} days of the week left; it can't be ready until the differences are explained or fixed (a fix restarts its week).` : `${days(left)} days of the week left; it can't be ready until that measure is at zero (it counts the views' differences, which the switches before it fix).`)
      for (const b of blockers) words.push(`Before it goes on: ${b}.`)
    }
    // The record's own switch has nothing to switch on: its verdict says whether the record is clean enough to carry the rest.
    const record = s.name === 'jobs.shadow'
    const headline = record && verdict !== 'tripped' && verdict !== 'not-started'
      ? verdict === 'ready' || verdict === 'proven' ? 'Clean: the record can carry the other switches' : verdict === 'needs-a-look' ? 'Not clean yet (differences to look at)' : 'Not clean yet (still watching)'
      : verdict === 'on' ? 'On' : verdict === 'ready' ? 'Ready to switch on: yes' : verdict === 'proven' ? `Ready to switch on: once ${blockers.join('; ')}` : verdict === 'watching' ? 'Ready to switch on: not yet (still watching)' : verdict === 'needs-a-look' ? (ownDiffs ? 'Ready to switch on: no (differences to look at)' : 'Ready to switch on: no (its weekly measure isn’t at zero yet)') : verdict === 'tripped' ? 'Ready to switch on: no (it switched itself off)' : 'Ready to switch on: not yet (not running)'
    out.push({ name: s.name, step: s.step, what: s.what, mode: c.mode, source: c.source, since: c.since, observedDays: days(observed), daysLeft: days(left), provenAt: c.since === null ? null : c.since + WEEK_MS, seen, measures, blockers, verdict, headline, words, oneLine: s.oneLine })
  }
  return out
}

// The whole review in plain words.
export function readinessWords(list: readonly Readiness[], now: number): string {
  const lines = [`# Job switches: ready to switch on? (read ${when(now)})`, '', 'In the order they go on. Ready means: 7 days in shadow, enough real cases compared, no unexpected difference, no trip, the weekly report’s measure at zero, and the switches it builds on already on.', '']
  list.forEach((r, k) => {
    lines.push(`## ${k}. ${r.name} (${r.step}): ${r.headline}`)
    lines.push(`${r.what}.`)
    for (const w of r.words) lines.push(w.startsWith('  - ') ? w : `- ${w}`)
    lines.push('')
  })
  const next = list.find((r) => r.verdict !== 'on' && r.name !== 'jobs.shadow')
  if (next) lines.push(`Next to switch on: ${next.name} (${next.step}) — ${next.headline.replace(/^Ready to switch on: /, '')}.`)
  return lines.join('\n') + '\n'
}
