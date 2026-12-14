// Evani.commons: code items in the new flow (tab 1.5.138), Evani.Dev's starter mechanics (docs/MECHANICS.md).
//
// The old tab's mechanics.js (v1.5.95) made a mechanic a column of its own kind; the owner's words of 2026-11-18 are
// there ("the reviewer for mechanics is not reviewing visual, it is reviewing code", checked by "code review plus an
// automatic test run in the 3D viewport"). The new flow keeps its rules, as the one record shape takes them
// (commonsRecords.ts CodeBuild, CodeReview; the bar in commonsQuality.ts trustedWhy):
//
// - The block is "mechanic-<id>@code": the catalogue's id, the style always "code" (never an art style).
// - Its lock is its spec: the catalogue row's spec lines, run marks and the five code-review checks, written exactly as
//   tools/mechanics/gen-mechdata.mjs hashes them (`spec_sha256`), so a review made against an older spec never counts.
//   The "certified prompt" is the same spec in words, for the helpers to read.
// - The build is a commit and its automatic run: tools/mechanics/mech-run.mjs's run.json, which Evani.App holds to the
//   catalogue's marks itself (it plays the script twice, and the two must give the same numbers).
// - The review is a code review: a score in stars (0 to 5, halves), findings by file and line, and the five checks. A
//   round with a failed check, a blocker finding or a failed run is capped at CODE_CAP, below every goal.
// - It counts (trusted) only with a trusted, attested reviewer that is not its author, against the current spec, with
//   the run passed, every check passed and no blocker; and it is kept only when it beats the mechanic's best round so
//   far. It is never packed, sent or shared to Evani.app, and Evani.app keeps no record of it.
//
// Pure but for reading the catalogue file. No Electron.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { CODE_CAP, FINDING_SEVERITIES } from '../../shared/commonsRecords.ts'
import type { CodeCheck, CodeFinding, CodeReview, CodeRun } from '../../shared/commonsRecords.ts'

export const CATALOGUE_FILE = ['catalog', 'mechanics', 'mechanics.json'] as const
// The work folder's run report (mech-run.mjs --out <work folder> writes it there).
export const RUN_FILE = 'run.json'
export const MAX_RUN_BYTES = 1024 * 1024

export interface MechanicMarks {
  moved_m: number
  boxes_knocked: number
  landed_on_box: boolean
}
export interface Mechanic {
  id: string
  name: string
  group: string
  summary: string
  feature: string
  spec: string[]
  run: MechanicMarks
  controls: string[]
}
export interface MechanicCheck {
  id: string
  what: string
}
export interface MechanicCatalogue {
  list: Mechanic[]
  checks: MechanicCheck[]
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '')
const ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,68}[a-z0-9])?$/
export const sha256 = (text: string | Uint8Array): string => crypto.createHash('sha256').update(text).digest('hex')

// The catalogue as data, or null when it cannot be read. Only rows with an id, a name, spec lines and run marks count,
// as the old tab's loader took them.
export function catalogueOf(raw: unknown): MechanicCatalogue | null {
  if (!isObj(raw) || !Array.isArray(raw.mechanics)) return null
  const list: Mechanic[] = []
  for (const m of raw.mechanics as unknown[]) {
    if (!isObj(m) || typeof m.id !== 'string' || !ID_RE.test(m.id) || typeof m.name !== 'string' || !Array.isArray(m.spec) || !isObj(m.run)) continue
    list.push({
      id: m.id,
      name: m.name,
      group: typeof m.group === 'string' ? m.group : '',
      summary: typeof m.summary === 'string' ? m.summary : '',
      feature: typeof m.feature === 'string' ? m.feature : '',
      spec: (m.spec as unknown[]).filter((x): x is string => typeof x === 'string'),
      run: m.run as unknown as MechanicMarks,
      controls: Array.isArray(m.controls) ? (m.controls as unknown[]).filter((x): x is string => typeof x === 'string') : []
    })
  }
  const review = isObj(raw.review) && Array.isArray(raw.review.checks) ? (raw.review.checks as unknown[]) : []
  const checks = review.filter((c): c is Record<string, unknown> => isObj(c) && typeof c.id === 'string').map((c) => ({ id: String(c.id), what: String(c.what ?? '') }))
  return { list, checks }
}
// The catalogue of an engine checkout (catalog/mechanics/mechanics.json), or null.
export function readMechanics(projectDir: string): MechanicCatalogue | null {
  try {
    return catalogueOf(JSON.parse(fs.readFileSync(path.join(projectDir, ...CATALOGUE_FILE), 'utf8')))
  } catch {
    return null
  }
}

// The spec a round is built and reviewed against, exactly as tools/mechanics/gen-mechdata.mjs hashes it: its SHA-256 is
// the catalogue's `spec_sha256` (the tab's mechdata.js), the mechanic's lock.
export function specText(m: Mechanic, checks: readonly MechanicCheck[]): string {
  return JSON.stringify({ id: m.id, spec: m.spec, run: m.run, checks: checks.map((c) => [c.id, c.what]) })
}
export const marksWords = (m: Mechanic): string =>
  `moves at least ${m.run.moved_m} m, knocks over at least ${m.run.boxes_knocked} box${m.run.boxes_knocked === 1 ? '' : 'es'}${m.run.landed_on_box ? ', stands on a box' : ''}, and the same script gives the same numbers twice`
// The same spec in words: what the author builds to and the reviewer holds the code to.
export function promptText(m: Mechanic, checks: readonly MechanicCheck[]): string {
  return [
    `${m.name} (mechanic ${m.id}, a code item of Evani.Dev: no picture, reviewed on its code).`,
    m.summary,
    '',
    `SPEC (catalog/mechanics/mechanics.json, spec ${sha256(specText(m, checks)).slice(0, 12)}):`,
    ...m.spec.map((s, i) => `${i + 1}. ${s}`),
    '',
    `AUTOMATIC RUN'S MARKS (tools/mechanics/mech-run.mjs --mechanic ${m.id}): it ${marksWords(m)}.`,
    '',
    'THE FIVE CHECKS of every code review:',
    ...checks.map((c) => `- ${c.id}: ${c.what}`),
    ...(m.controls.length ? ['', `Controls: ${m.controls.join('; ')}.`] : []),
    ...(m.feature ? [`Code: the Cargo feature ${m.feature} (crates/evani-mechanics).`] : [])
  ].join('\n')
}

// The run report held to the catalogue's marks (the old tab's mechRunOf, on mech-run.mjs's own run.json). A report that
// cannot be read, or is of another mechanic, is refused (`refused`); one that misses a mark is a failed run (`run`).
export function runOf(report: unknown, m: Mechanic): { run: CodeRun } | { refused: string } {
  if (!isObj(report) || !Array.isArray(report.runs)) return { refused: `${RUN_FILE} is not the report of tools/mechanics/mech-run.mjs (it has no runs)` }
  if (report.mechanic !== m.id) return { refused: `${RUN_FILE} is the run of ${str(report.mechanic, 60) || 'no mechanic'}, not of ${m.id}` }
  const runs = report.runs as unknown[]
  const first = isObj(runs[0]) ? (runs[0] as Record<string, unknown>) : null
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
  const moved = first ? Math.min(1_000_000, n(first.moved_m)) : 0
  const knocked = first ? Math.min(100_000, Math.floor(n(first.boxes_knocked))) : 0
  const landed = first !== null && first.landed_on_box === true
  const same = report.same_every_time === true
  const bad: string[] = []
  if (runs.length < 2) bad.push('the script was played fewer than two times')
  if (first === null) bad.push('the run gave no numbers')
  else {
    if (first.autoplay !== true) bad.push('the numbers are not from the automatic run')
    if (first.done !== true) bad.push('the script did not reach its end')
  }
  if (!(moved >= m.run.moved_m)) bad.push(`moved ${moved.toFixed(1)} m, the mark is ${m.run.moved_m} m`)
  if (!(knocked >= m.run.boxes_knocked)) bad.push(`knocked over ${knocked} box(es), the mark is ${m.run.boxes_knocked}`)
  if (m.run.landed_on_box && !landed) bad.push('never stood on a box, and the mark asks for it')
  if (!same) bad.push('the two plays did not give the same numbers')
  if (report.pass !== true) {
    const said = Array.isArray(report.problems) ? (report.problems as unknown[]).map((p) => str(p, 160)).filter(Boolean) : []
    bad.push(said.length ? `the run tool did not pass it (${said.slice(0, 2).join('; ')})` : 'the run tool did not pass it')
  }
  const pass = bad.length === 0
  return { run: { pass, why: pass ? '' : bad.join('; ').slice(0, 600), moved_m: Math.round(moved * 1000) / 1000, boxes_knocked: knocked, landed_on_box: landed, same_every_time: same } }
}

// A reviewer's code review as it came in: { score, findings, checks, summary } (the old tab's mechReviewIn). Back: the
// review's stars (capped), its code part, and its wrong and fixes lines; or the plain reason it is refused.
export function codeReviewOf(a: Record<string, unknown>, checks: readonly MechanicCheck[], run: CodeRun): { stars: number; code: CodeReview; wrong: string[]; fixes: string[] } | { refused: string } {
  const want = checks.map((c) => c.id)
  const score = a.score
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 5 || Math.round(score * 2) !== score * 2) return { refused: 'score is the code’s score, 0 to 5 in half stars' }
  if (!Array.isArray(a.findings) || a.findings.length > 30) return { refused: 'findings is a list of up to 30 findings: [{ severity: blocker|major|minor, file, line, problem, fix }] (an empty list when there are none)' }
  const findings: CodeFinding[] = []
  for (const f of a.findings as unknown[]) {
    const file = isObj(f) ? str(f.file, 160).replace(/\\/g, '/') : ''
    const problem = isObj(f) ? str(f.problem, 300) : ''
    if (!isObj(f) || !(FINDING_SEVERITIES as readonly string[]).includes(f.severity as string) || !file || file.startsWith('/') || /^[A-Za-z]:/.test(file) || !problem) return { refused: 'Each finding needs severity (blocker, major or minor), file (its path in the repository) and problem (and line and fix when you can)' }
    const line = Number.isInteger(f.line) && (f.line as number) > 0 && (f.line as number) <= 10_000_000 ? (f.line as number) : 0
    findings.push({ severity: f.severity as CodeFinding['severity'], file, line, problem, fix: str(f.fix, 300) })
  }
  if (!Array.isArray(a.checks)) return { refused: `checks needs every one of: ${want.join(', ')}, each { id, pass: true or false, note }` }
  const given = a.checks as unknown[]
  const out: CodeCheck[] = []
  for (const id of want) {
    const c = given.find((x) => isObj(x) && x.id === id)
    if (!isObj(c) || typeof c.pass !== 'boolean') return { refused: `checks needs every one of: ${want.join(', ')}, each { id, pass: true or false, note }` }
    out.push({ id, pass: c.pass, note: str(c.note, 240) })
  }
  if (given.length !== want.length) return { refused: `checks are exactly the catalogue’s ${want.length}: ${want.join(', ')}` }
  const capped = findings.some((f) => f.severity === 'blocker') || out.some((c) => !c.pass) || !run.pass
  const stars = capped && score > CODE_CAP ? CODE_CAP : score
  const at = (f: CodeFinding): string => `${f.file}${f.line ? `:${f.line}` : ''}`
  const wrong = findings.length ? findings.slice(0, 8).map((f) => `${f.severity}, ${at(f)}: ${f.problem}`.slice(0, 300)) : [run.pass ? 'No findings: the code meets the spec.' : `The automatic run did not pass: ${run.why}`.slice(0, 300)]
  const fixes = findings.filter((f) => f.fix).slice(0, 12).map((f) => `${at(f)}: ${f.fix}`.slice(0, 200))
  return { stars, code: { findings, checks: out, summary: str(a.summary, 300), capped }, wrong, fixes }
}
