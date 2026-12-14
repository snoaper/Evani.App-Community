// The full view behind a review's "needs you" card (owner, 2026-11-09: on a Visual review card, "I like this but I feel
// like I need to be able to open this window up"): every finding in whole and the round's pictures, so the owner can judge
// before choosing. The card's own lines stay short; this is what "See pictures" opens. Pure and Electron-free: the card
// raised in src/main/qqLoopControl.ts carries it, the dialog is src/renderer/src/components/ReviewDetailDialog.tsx, and a
// picture is read by the main process from this list only (src/main/qqReviewDetailCore.ts), never from a path the page names.
//
// Since 11 Nov 2026 (format 2, QQ-18 and QQ-19) each finding carries its two parts: `human` (the owner's plain view, shown
// by default, with its picture pair as places in `pictures`) and `agent` (the evidence, under "Technical evidence", and
// what the helper gets when the owner applies the change); with its severity as Critical, Minor or Informational, who acts
// on it (`handling`), and the owner's decisions as he makes them (`decisions`). qqReviewView builds the dialog's pages,
// summary and hand-off from it; a card saved before (no format) is read the same way (src/shared/qqFindings.ts qqFindingView).

import type { QQIssue, QQState } from './qqLoop'
import {
  QQ_LEVEL_WORDS,
  qqDecide,
  qqDecisionBatch,
  qqFindingView,
  qqIssueLevel,
  qqReviewPages,
  qqReviewSummary,
  type QQDecision,
  type QQDecisionBatch,
  type QQDecisions,
  type QQDetailHuman,
  type QQFindingAgent,
  type QQFindingView,
  type QQHandling,
  type QQLevel,
  type QQReviewPage,
  type QQReviewSummary
} from './qqFindings'

export interface QQDetailFinding {
  id: string
  key?: string // unique within the card (format 2): what decisions are saved by
  severity: string // the words shown: "Critical", "Minor", "Informational" (Visual review), or "Blocker", "Major", "Minor" (Code review)
  level?: QQLevel // format 2
  handling?: QQHandling // format 2: the owner decides, Evani.App passes it on by itself, or it is for information
  human?: QQDetailHuman // format 2: the owner's plain view
  agent?: QQFindingAgent // format 2: the agent's evidence
  // The older fields, kept for the dialog until it reads the parts above.
  area: string
  problem: string
  expected: string
  evidence?: string // what the reviewer would expect to see if it were met
  delivered?: string // what it saw
  gap?: string
  verify?: string
}

export interface QQDetailPicture {
  file: string // a full path the main process reads (and only reads from this list)
  label: string // "view · part"
  role?: 'ours' | 'reference'
}

export interface QQReviewDetail {
  kind: 'visual' | 'code'
  title: string
  rounds?: { used: number; cap: number }
  findings: QQDetailFinding[]
  pictures: QQDetailPicture[]
  numbers?: string[] // what the helper measured
  brief?: string[] // the reviewer's fix list, one line each
  format?: 2 // findings carry their two parts (absent: a card saved before 11 Nov 2026)
  reviewKey?: string // which review round it is: every card of one round shares its decisions
  decisions?: QQDecisions // the owner's Apply change / Keep current, by finding key, saved as made
  sent?: QQReviewSent // the dialog's one final send happened (QQ-19): what went, what was kept; the round's cards are settled
}

// Where the one final send went: the helper's thread, the orchestrator's chat, Next steps (no thread could take it), or
// nowhere (everything was kept, or it had already been sent).
export type QQSentTo = 'thread' | 'orchestrator' | 'steps' | 'none'
export interface QQReviewSent {
  at: number
  applied: string[] // finding keys sent to be made
  kept: string[] // finding keys kept as they are (nothing of them was sent)
  to: QQSentTo
  line: string // the plain sentence the card and the dialog show
}

// The key of a QQloop question card (src/main/qqLoopControl.ts): only these cards can send a batch of changes.
export const QQ_ASK_KEY_PREFIX = 'qqloop:ask:'

// The plain sentence for a send: on the card's folded line and at the top of the dialog afterwards.
export function qqSentLine(applied: number, kept: number, to: QQSentTo): string {
  const keptPart = kept ? ` ${kept === 1 ? '1 finding was' : `${kept} findings were`} kept as ${kept === 1 ? 'it is' : 'they are'}.` : ''
  const changes = applied === 1 ? '1 approved change' : `${applied} approved changes`
  if (!applied) return to === 'none' && kept ? `Nothing was sent: you kept everything as it is.` : 'Nothing was sent: there was nothing to change.'
  if (to === 'thread') return `Sent ${changes} to the helper.${keptPart}`
  if (to === 'orchestrator') return `Sent ${changes} to the orchestrator.${keptPart}`
  if (to === 'steps') return `The helper's thread has closed, so ${applied === 1 ? 'the approved change was' : `the ${changes} were`} added to Next steps.${keptPart}`
  return `${applied === 1 ? 'This change was' : 'These changes were'} already sent earlier, so nothing new was sent.${keptPart}`
}

export const QQ_DETAIL_FINDINGS_MAX = 40
export const QQ_DETAIL_PICTURES_MAX = 24
const clip = (t: unknown, n: number): string => {
  const s = String(t ?? '').replace(/\s+/g, ' ').trim()
  return s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`
}
const sameText = (a?: string, b?: string): boolean => !!a && !!b && a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

export const qqDetailSeverity = (i: Pick<QQIssue, 'severity' | 'visual'>): string =>
  i.visual ? QQ_LEVEL_WORDS[qqIssueLevel(i.severity)] : i.severity === 'blocker' ? 'Blocker' : i.severity === 'major' ? 'Major' : 'Minor'

// The agent's evidence of one issue: everything the reviewer said about it, for "Technical evidence" and the helper.
export function qqAgentPart(i: QQIssue): QQFindingAgent {
  return {
    id: clip(i.id, 40),
    where: clip(i.area, 400),
    observed: clip(i.delivered && !sameText(i.delivered, i.problem) ? `${i.problem} ${i.delivered}` : i.problem, 1500),
    expected: clip(i.expected, 1000),
    ...(i.gap ? { measured: clip(i.gap, 600) } : {}),
    ...(i.reasoning || (i.evidence && !sameText(i.evidence, i.expected)) ? { reasoning: clip(i.reasoning || i.evidence, 2000) } : {}),
    ...(i.correction ? { correction: clip(i.correction, 2000) } : {}),
    ...(i.verify ? { verify: clip(i.verify, 600) } : {})
  }
}

// `decide`: the owner decides this one (a needs-you finding this card was raised for). `place`: a picture's place in the
// card's list, by file (added when missing), so the human part names pictures by place and never by path.
export function qqDetailFinding(i: QQIssue, o: { decide?: boolean; key?: string; place?: (p: { file: string; label: string; role?: 'ours' | 'reference' }) => number | undefined } = {}): QQDetailFinding {
  const level = qqIssueLevel(i.severity)
  const handling: QQHandling = level === 'informational' ? 'info' : o.decide ? 'decide' : 'auto'
  const h = i.human
  const expected = h?.expected && o.place ? o.place(h.expected) : undefined
  const current = h?.current && o.place ? o.place(h.current) : undefined
  const human: QQDetailHuman | undefined = h
    ? {
        title: h.title,
        explanation: h.explanation,
        ...(h.change ? { change: h.change } : {}),
        ...(h.group ? { group: h.group, ...(h.groupName ? { groupName: h.groupName } : {}) } : {}),
        ...(expected !== undefined ? { expected } : {}),
        ...(current !== undefined ? { current } : {}),
        ...(h.outline ? { outline: h.outline } : {}),
        ...(h.derived ? { derived: true as const } : {})
      }
    : undefined
  return {
    id: clip(i.id, 40),
    key: o.key ?? clip(i.id, 40),
    severity: qqDetailSeverity(i),
    level,
    handling,
    ...(human ? { human } : {}),
    agent: qqAgentPart(i),
    area: clip(i.area, 160),
    problem: clip(i.problem, 700),
    expected: clip(i.expected, 700),
    // Each only when it says something the problem and expected look don't (they were once copies of them).
    ...(i.evidence && !sameText(i.evidence, i.expected) ? { evidence: clip(i.evidence, 500) } : i.verify ? { evidence: clip(i.verify, 500) } : {}),
    ...(i.delivered && !sameText(i.delivered, i.problem) ? { delivered: clip(i.delivered, 500) } : {}),
    ...(i.gap ? { gap: clip(i.gap, 400) } : {}),
    ...(i.verify && i.evidence ? { verify: clip(i.verify, 400) } : {})
  }
}

// The pictures a Visual review round looked at (kept with the review's state: src/shared/qqVisual.ts `previous`).
export function qqDetailPictures(s: QQState | undefined): QQDetailPicture[] {
  const list = s?.visual?.previous?.pictures ?? []
  return list.filter((p) => p && typeof p.file === 'string' && p.file.trim()).slice(0, QQ_DETAIL_PICTURES_MAX).map((p) => ({ file: p.file, label: clip(p.label, 160), ...(p.role ? { role: p.role } : {}) }))
}

// `lead`: the issue a one-issue card is about, shown first. `issues`: the ones put to the owner with it (each needs a
// decision). The rest of the round's findings follow. `reviewKey`: the round, so its cards share their decisions.
export function qqReviewDetail(o: { kind: 'visual' | 'code'; title: string; issues: readonly QQIssue[]; state?: QQState; lead?: QQIssue; reviewKey?: string }): QQReviewDetail {
  const seen = new Set<string>()
  const all: QQIssue[] = []
  const asked = new Set<string>()
  for (const i of [...(o.lead ? [o.lead] : []), ...o.issues]) if (i.needs_user || i === o.lead) asked.add(`${i.id}|${i.problem}`)
  for (const i of [...(o.lead ? [o.lead] : []), ...o.issues, ...(o.state?.subs[o.state.subs.length - 1]?.issues ?? [])]) {
    const k = `${i.id}|${i.problem}`
    if (seen.has(k)) continue
    seen.add(k)
    all.push(i)
  }
  const v = o.state?.visual?.previous
  const pictures = o.kind === 'visual' ? qqDetailPictures(o.state) : []
  const place = (p: { file: string; label: string; role?: 'ours' | 'reference' }): number | undefined => {
    const at = pictures.findIndex((x) => x.file === p.file)
    if (at >= 0) return at
    if (!p.file.trim() || pictures.length >= QQ_DETAIL_PICTURES_MAX) return undefined
    pictures.push({ file: p.file, label: clip(p.label, 160), ...(p.role ? { role: p.role } : {}) })
    return pictures.length - 1
  }
  // A finding's key: its id, or with two of one id (two looks of one round both said "V1"), the id and a short mark of
  // what it found. The same in every card of the round, whichever finding leads it.
  const ids = new Map<string, number>()
  for (const i of all) ids.set(clip(i.id, 36), (ids.get(clip(i.id, 36)) ?? 0) + 1)
  const keyOf = (i: QQIssue): string => {
    const base = clip(i.id, 36) || 'F'
    if ((ids.get(base) ?? 0) < 2) return base
    let h = 5381
    for (const c of i.problem) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0
    return `${base}#${h.toString(36).slice(0, 6)}`
  }
  return {
    kind: o.kind,
    title: clip(o.title, 200),
    ...(o.state && o.kind === 'visual' ? { rounds: { used: o.state.full, cap: o.state.cap } } : {}),
    findings: all.slice(0, QQ_DETAIL_FINDINGS_MAX).map((i) => qqDetailFinding(i, { decide: asked.has(`${i.id}|${i.problem}`), key: keyOf(i),...(o.kind === 'visual' ? { place } : {}) })),
    pictures,
    ...(o.kind === 'visual' && v?.numbers?.filter((x) => x).length ? { numbers: v.numbers.filter((x) => x).slice(0, 20).map((x) => clip(x, 300)) } : {}),
    ...(o.kind === 'visual' && v?.brief ? { brief: [v.brief.objective, ...v.brief.changes, ...v.brief.acceptance.map((a) => `Done when: ${a}`)].filter(Boolean).slice(0, 20).map((x) => clip(x, 300)) } : {}),
    format: 2,
    ...(o.reviewKey ? { reviewKey: o.reviewKey } : {}),
    decisions: {}
  }
}

// ---- What the review dialog shows (QQ-19): one finding or group per page, the summary, and the one hand-off ----

export interface QQReviewView {
  title: string
  rounds?: { used: number; cap: number }
  pictures: QQDetailPicture[] // the ids in each finding's picture pair are places in this list (ask:reviewPicture)
  findings: QQFindingView[]
  pages: QQReviewPage[]
  summary: QQReviewSummary
  batch: QQDecisionBatch
  numbers: string[]
  brief: string[]
}

// The dialog's whole view of a card's review: built from the human parts alone by default (the evidence only fills
// "Technical evidence" and the hand-off). A card saved before format 2 reads the same way, its first finding being the
// one it asked the owner about.
export function qqReviewView(d: QQReviewDetail, decisions: QQDecisions = d.decisions ?? {}, tool?: string): QQReviewView {
  const old = d.format !== 2
  const findings = d.findings.map((f, n) => qqFindingView(old ? { ...f, key: f.key ?? (d.findings.findIndex((g) => g.id === f.id) === n ? f.id : `${f.id}#${n + 1}`) } : f, n, { pictures: d.pictures.length, lead: old && n === 0 }))
  return {
    title: d.title,
    ...(d.rounds ? { rounds: d.rounds } : {}),
    pictures: d.pictures,
    findings,
    pages: qqReviewPages(findings, decisions),
    summary: qqReviewSummary(findings, decisions),
    batch: qqDecisionBatch(findings, decisions, tool),
    numbers: d.numbers ?? [],
    brief: d.brief ?? []
  }
}

// A choice made in the dialog (Apply change, Keep current, or taken back with null) on findings by their keys (a page's
// keys for a group): the card's new decisions. Keys of findings that don't need a decision are ignored. The main process
// saves the result on the card and on every open card of the same round (askUserCore.ts reviewDecide).
export function qqDetailDecide(d: QQReviewDetail, keys: readonly string[], choice: QQDecision | null): QQDecisions {
  return qqDecide(qqReviewView(d).findings, d.decisions ?? {}, { keys }, choice)
}

// The button's words: pictures are what the owner asked to see; a card with none still opens its findings.
export const qqDetailButtonText = (d: Pick<QQReviewDetail, 'pictures'>): string => (d.pictures.length ? 'See pictures' : 'See full review')

// The same view as plain text, for the card's Details section (and a phone, which has no dialog): a finding's plain words
// when it has them (its evidence stays in the dialog's Technical evidence), otherwise its older lines.
export function qqDetailText(d: QQReviewDetail): string {
  const lines: string[] = []
  if (d.rounds) lines.push(`${d.title} (${d.rounds.used} of ${d.rounds.cap} rounds used)`)
  else if (d.title) lines.push(d.title)
  d.findings.forEach((f, n) => {
    if (f.human && !f.human.derived) {
      lines.push('', `${n + 1}. ${f.severity} · ${f.human.title}`, f.human.explanation)
      if (f.human.change) lines.push(`What should change: ${f.human.change}`)
      return
    }
    lines.push('', `${n + 1}. ${f.severity}${f.area ? ` · ${f.area}` : ''}`, `Problem: ${f.problem}`, `Expected: ${f.expected}`)
    if (f.delivered && !sameText(f.delivered, f.problem)) lines.push(`What it saw: ${f.delivered}`)
    if (f.evidence && !sameText(f.evidence, f.expected)) lines.push(`Evidence: ${f.evidence}`)
  })
  if (d.numbers?.length) lines.push('', 'Measured:', ...d.numbers.map((x) => `• ${x}`))
  return lines.join('\n').slice(0, 12000)
}
