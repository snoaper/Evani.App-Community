// Stage 6 T10, structured reports (docs/refactor/stage6-tools.md 3.4 and T10; DELIVERY-024): a helper ends by filling one
// form, submit_report, on every engine, and Evani.App reads its fields directly. This file is the form itself: its fields,
// how a call's input is read (leniently: a report is always accepted, WORKERS-016; only what changed is required), how it
// renders in today's report format (so the ready card, the decision card, the file list and the orchestrator read the
// same report as from prose), its own criteria as acceptance ticks for S5's ending (no text parsed), and, for the shadow,
// what the form would have carried for a report that came as prose.
//
// Pure: no Electron, no zod (the tool's schema is src/main/submitReportTool.ts). tests/reportForm.test.mjs.

import type { AcceptanceTick } from './doneCheck'
import { acceptanceTicks } from './doneCheck'

export type CheckResult = 'passed' | 'failed' | 'not run'
export interface ReportCheck { check: string; result: CheckResult; detail?: string }
export interface ReportCriterion { criterion: string; met: boolean; evidence?: string; outside?: boolean }
export interface ReportDecision {
  question: string
  situation?: string // ASK-20: which job asks and what was happening
  why?: string
  options: { label: string; effect?: string }[]
  recommended?: number // 1-based
  recommended_reason?: string
  details?: string
}
export interface ReportForm {
  whats_different?: string
  what_to_check?: string // "What to check: …", or "Nothing to try yet: …"
  what_it_means?: string
  what_changed: string
  checks?: ReportCheck[]
  files?: string[]
  acceptance?: ReportCriterion[]
  notes?: string
  decision?: ReportDecision
  // Per-project lessons (src/shared/lessonMemory.ts, REP-08; offered only while they are on): one lesson or "NO_ENTRY", and
  // votes on the lessons this helper was shown. Kept as given; lessonMemory.ts validates them.
  lesson?: { cue: string; lesson: string; evidence: string; confidence: string } | 'NO_ENTRY'
  lesson_votes?: { id: string; vote: string }[]
}

// What a run keeps (AgentRun.formReport): the form, its rendering, when it arrived.
export interface FormReport { at: number; form: ReportForm; text: string }

export const SUBMIT_REPORT_TOOL = 'submit_report'

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').replace(/\r\n/g, '\n').trim()
const oneLine = (v: unknown): string => str(v).replace(/\s*\n+\s*/g, ' ')
const list = (v: unknown): unknown[] => {
  if (Array.isArray(v)) return v
  if (typeof v === 'string' && v.trim().startsWith('[')) {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : [] } catch { return [] }
  }
  return v === undefined || v === null || v === '' ? [] : [v]
}
const yes = (v: unknown): boolean => v === true || (typeof v === 'string' && /^(?:true|yes|met|done|✓|passed)$/i.test(v.trim()))

function resultOf(v: unknown): CheckResult {
  const t = str(v).toLowerCase()
  if (/^(?:pass|passed|ok|green|success|succeeded|✓)/.test(t)) return 'passed'
  if (/^(?:fail|failed|failing|red|error|✗)/.test(t)) return 'failed'
  return 'not run'
}

export type FormRead = { ok: true; form: ReportForm } | { ok: false; why: string }

/**
 * A submit_report call's input as a form. Lenient (a small model's loose call is still a report): strings trimmed, empty
 * parts dropped, a list sent as JSON text read, a check's result read from its words. Only `what_changed` is needed.
 */
export function readReportForm(args: unknown): FormRead {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  const what = str(a.what_changed)
  if (!what) return { ok: false, why: 'Say what changed (what_changed), in a sentence or two: it is the one part the report needs. Everything else you can fill in is welcome.' }
  const form: ReportForm = { what_changed: what }
  for (const k of ['whats_different', 'what_to_check', 'what_it_means'] as const) { const t = oneLine(a[k]); if (t) form[k] = t }
  const checks = list(a.checks).map((c) => (typeof c === 'string' ? { check: oneLine(c), result: 'not run' as CheckResult } : { check: oneLine((c as any)?.check ?? (c as any)?.name), result: resultOf((c as any)?.result ?? (c as any)?.status), ...(oneLine((c as any)?.detail) ? { detail: oneLine((c as any)?.detail) } : {}) })).filter((c) => c.check)
  if (checks.length) form.checks = checks.slice(0, 30)
  const files = list(a.files).map((f) => oneLine(f)).filter(Boolean)
  if (files.length) form.files = [...new Set(files)].slice(0, 200)
  const acceptance = list(a.acceptance).map((c) => {
    const o = (c && typeof c === 'object' ? c : { criterion: c }) as Record<string, unknown>
    const criterion = oneLine(o.criterion ?? o.text)
    return { criterion, met: yes(o.met), ...(oneLine(o.evidence) ? { evidence: oneLine(o.evidence) } : {}), ...(yes(o.outside) ? { outside: true } : {}) }
  }).filter((c) => c.criterion)
  if (acceptance.length) form.acceptance = acceptance.slice(0, 12)
  const notes = str(a.notes)
  if (notes) form.notes = notes
  const d = (a.decision && typeof a.decision === 'object' ? a.decision : null) as Record<string, unknown> | null
  if (d && oneLine(d.question)) {
    const options = list(d.options).map((o) => (typeof o === 'string' ? { label: oneLine(o) } : { label: oneLine((o as any)?.label), ...(oneLine((o as any)?.effect) ? { effect: oneLine((o as any)?.effect) } : {}) })).filter((o) => o.label).slice(0, 5)
    const rec = Number(d.recommended)
    form.decision = {
      question: oneLine(d.question), options,
      ...(oneLine(d.situation) ? { situation: oneLine(d.situation) } : {}),
      ...(oneLine(d.why) ? { why: oneLine(d.why) } : {}),
      ...(Number.isInteger(rec) && rec >= 1 && rec <= options.length ? { recommended: rec } : {}),
      ...(oneLine(d.recommended_reason) ? { recommended_reason: oneLine(d.recommended_reason) } : {}),
      ...(oneLine(d.details) ? { details: oneLine(d.details) } : {})
    }
  }
  const l = a.lesson
  if (typeof l === 'string' && /^no[_ ]?entry$/i.test(l.trim())) form.lesson = 'NO_ENTRY'
  else if (l && typeof l === 'object' && oneLine((l as any).lesson)) form.lesson = { cue: oneLine((l as any).cue), lesson: oneLine((l as any).lesson), evidence: oneLine((l as any).evidence), confidence: oneLine((l as any).confidence) }
  const votes = list(a.lesson_votes).map((v) => (v && typeof v === 'object' ? { id: oneLine((v as any).id), vote: oneLine((v as any).vote) } : null)).filter((v): v is { id: string; vote: string } => !!v && !!v.id && !!v.vote)
  if (votes.length) form.lesson_votes = votes.slice(0, 10)
  return { ok: true, form }
}

const NOTHING_YET = /^nothing to try yet\s*:?\s*/i

/** The form in today's report format (src/shared/workerReport.ts WORKER_REPORT_RULE), read by every prose reader. */
export function renderReport(f: ReportForm): string {
  const L: string[] = []
  if (f.whats_different) L.push(`What's different: ${f.whats_different}`)
  if (f.what_to_check) L.push(NOTHING_YET.test(f.what_to_check) ? `Nothing to try yet: ${f.what_to_check.replace(NOTHING_YET, '')}` : `What to check: ${f.what_to_check}`)
  if (f.what_it_means) L.push(`What it means: ${f.what_it_means}`)
  if (L.length) L.push('')
  L.push(`What changed: ${f.what_changed}`)
  if (f.checks?.length) {
    L.push('', 'How it was checked:')
    for (const c of f.checks) L.push(`- ${c.check}: ${c.result}${c.detail ? ` (${c.detail})` : ''}`)
  }
  if (f.notes) L.push('', f.notes)
  if (f.files?.length) L.push('', 'Files:', ...f.files)
  if (f.acceptance?.length) {
    L.push('', 'Acceptance:')
    for (const c of f.acceptance) L.push(`${c.met ? '✓' : c.outside ? '○' : '✗'} ${c.criterion}${c.evidence ? ` — ${c.evidence}` : ''}`)
  }
  const d = f.decision
  if (d) {
    L.push('', `Decision: ${d.question}`)
    if (d.situation) L.push(`Situation: ${d.situation}`)
    if (d.why) L.push(`Why: ${d.why}`)
    d.options.forEach((o, i) => L.push(`Option ${i + 1}: ${o.label}${o.effect ? ` | ${o.effect}` : ''}`))
    if (d.recommended) L.push(`Recommended: ${d.recommended}${d.recommended_reason ? ` | ${d.recommended_reason}` : ''}`)
    if (d.details) L.push(`Details: ${d.details}`)
  }
  // Per-project lessons (src/shared/lessonMemory.ts): as Lesson lines, the same a report written as text carries.
  if (f.lesson === 'NO_ENTRY') L.push('', 'Lesson: NO_ENTRY')
  else if (f.lesson) L.push('', `Lesson cue: ${f.lesson.cue}`, `Lesson: ${f.lesson.lesson}`, `Lesson evidence: ${f.lesson.evidence}`, `Lesson confidence: ${f.lesson.confidence}`)
  if (f.lesson_votes?.length) L.push(...(f.lesson ? [] : ['']), `Lesson votes: ${f.lesson_votes.map((v) => `${v.id} ${v.vote}`).join(', ')}`)
  return L.join('\n').trim()
}

/** The form's own criteria as acceptance ticks (S5's ending reads these: no text parsed). */
export function formTicks(f: ReportForm): AcceptanceTick[] {
  return (f.acceptance ?? []).map((c, i) => ({ met: c.met, text: c.criterion, ...(c.evidence ? { evidence: c.evidence } : {}), ordinal: i + 1, ...(!c.met && c.outside ? { outside: true as const } : {}) }))
}

/** The form report that counts for a run's latest end: one that arrived after it started (a resumed run keeps its own). */
export function formReportOf(run: { formReport?: FormReport; startedAt?: number } | null | undefined): FormReport | undefined {
  const r = run?.formReport
  if (!r || !r.form || typeof r.text !== 'string') return undefined
  return r.at >= (run!.startedAt ?? 0) ? r : undefined
}

// ---- The shadow: what a prose report would have carried as a form (counts only) ----

export interface ProseParts { lines: number; files: number; acceptance: number; decision: boolean; checks: boolean }
const PATH_LINE = /^\s*(?:[-*]\s+)?(?:[A-Za-z]:[\\/]|\/|\.{0,2}[\\/])?[\w .@()-]+(?:[\\/][\w .@()-]+)+\.\w{1,8}\s*$/
export function proseParts(text: string | null | undefined): ProseParts {
  const t = String(text ?? '')
  return {
    lines: ['What[\'’]s different', 'What to check|Nothing to try yet', 'What it means'].filter((l) => new RegExp(`^[ \\t>*_#-]*(?:${l})\\s*:`, 'im').test(t)).length,
    files: t.split(/\r?\n/).filter((l) => PATH_LINE.test(l)).length,
    acceptance: acceptanceTicks(t).length,
    decision: /^\s*Decision\s*:/im.test(t),
    checks: /\b(?:passed|passes|failed|fails|npm test|typecheck|tests?\b)/i.test(t)
  }
}

// ---- The helper's brief, while the form is offered ----

import { REPORT_FORM_RULE } from './bible/reports' // words: the Evani Bible
export { REPORT_FORM_RULE }
