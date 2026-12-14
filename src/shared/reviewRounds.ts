// A helper's Visual review, shown in its own chat (owner, 2026-11-03: "when doing the visual picture review I want to see
// the back and forth and the images used for the visual review in the Helper chat window"; placement: "mixed in with the
// helper's other updates, in timestamp order, but inside its own boundary (a box) within the chat").
//
// Each step of a Visual review is one record, written as it happens (src/main/qqLoopCore.ts → reviewRoundsCore.ts):
//   helper    ask          the helper asked for a round (its summary)
//   reviewer  brief        what the reviewer was asked, with the exact pictures it was given
//   reviewer  reply        what it found: its summary, each view's trend, its findings, its verdict
//   reviewer  second-look  a fresh reviewer's check of those findings
//   reviewer  result       what went back to the helper, and whether the review is over (`final`)
// The helper's transcript reads them back as `review` entries (src/main/transcript.ts), so they come with its conversation,
// live and after a restart; the thread view draws one box per review (threadTimeline, ThreadReviewBox.tsx).
// Electron-free; tests/reviewRounds.test.mjs.

import type { TranscriptEntry } from './transcript'
import { QQ_LABEL } from './bible/names'
import type { ThreadMediaItem, ThreadMediaShown } from './threadMedia'
import { QQ_UPGRADE_HEADING, qqUpgradeBriefMarkdown, type QQVisualFinding, type QQVisualReply } from './qqVisual'

export type ReviewWho = 'reviewer' | 'helper'
export type ReviewStep = 'ask' | 'brief' | 'reply' | 'second-look' | 'result'
export type ReviewTrend = 'first' | 'better' | 'same' | 'worse'

// What a picture is in a review (owner, 2026-11-04: "make it clear what our reference photos [are], and what other photos
// that we're trying to get towards"): a reference photo is the target the work aims at; a capture is the work's own
// render. Set from what the helper marked when it handed the pictures in (its visual-review.json part's "role"), never
// guessed from a caption or a file name. Absent in records written before 2026-11-04: those show as before.
export type ReviewPictureRole = 'reference' | 'capture'

export interface ReviewPicture {
  file: string // full path, as the reviewer was given it
  label: string // "Front view · ours"; a reference: its own label only ("Photo of the real cube")
  view?: string // the view it belongs to (its trend comes from the reply)
  earlier?: boolean // last round's picture, shown again for comparison
  role?: ReviewPictureRole
}

export interface ReviewRecord {
  v: 1
  id: string // unique in its helper's log
  at: number // ms since epoch
  round: number // the round it belongs to (1…cap)
  partial?: boolean // an early look: never counts as a round
  who: ReviewWho
  step: ReviewStep
  text: string // Markdown
  pictures?: ReviewPicture[]
  trends?: Record<string, ReviewTrend> // reply: each view's trend
  outcome?: string // result: pass, fix, capped, skipped, …
  final?: boolean // result: this Visual review is over
  // Which AI looked, in plain words ("GPT-6.1 Sol on Snoaper OpenAI (OpenAI)"): the reviewer's steps carry it, so the
  // thread says who reviewed, on which account. Absent in records written before 2026-11-04 and before one was chosen.
  by?: string
}

export const REVIEW_BY_MAX = 120
export const REVIEW_TEXT_MAX = 24_000 // room for a reviewer's whole upgrade brief (QQ-08)
export const REVIEW_PICTURES_MAX = 24
export const REVIEW_RECORDS_MAX = 600 // one helper's log; past it nothing more is written

const STEPS: readonly ReviewStep[] = ['ask', 'brief', 'reply', 'second-look', 'result']
const TRENDS: readonly ReviewTrend[] = ['first', 'better', 'same', 'worse']

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

// A record as written: checked and capped, or null.
export function cleanReviewRecord(raw: unknown): ReviewRecord | null {
  const o = raw as Partial<ReviewRecord> | null
  if (!o || typeof o !== 'object' || o.v !== 1) return null
  if (typeof o.id !== 'string' || !o.id || o.id.length > 200) return null
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || o.at <= 0) return null
  if (o.who !== 'reviewer' && o.who !== 'helper') return null
  if (!STEPS.includes(o.step as ReviewStep)) return null
  const round = Number.isInteger(o.round) && (o.round as number) >= 0 ? Math.min(o.round as number, 99) : 0
  const pictures = Array.isArray(o.pictures)
    ? o.pictures
        .filter((p): p is ReviewPicture => !!p && typeof p.file === 'string' && !!p.file && typeof p.label === 'string')
        .slice(0, REVIEW_PICTURES_MAX)
        .map((p) => ({
          file: p.file.slice(0, 1000),
          label: clip(p.label, 200),
          ...(typeof p.view === 'string' ? { view: clip(p.view, 200) } : {}),
          ...(p.earlier ? { earlier: true } : {}),
          ...(p.role === 'reference' || p.role === 'capture' ? { role: p.role } : {})
        }))
    : undefined
  const trends: Record<string, ReviewTrend> = {}
  if (o.trends && typeof o.trends === 'object') for (const [k, t] of Object.entries(o.trends).slice(0, 40)) if (TRENDS.includes(t as ReviewTrend)) trends[clip(k, 200)] = t as ReviewTrend
  return {
    v: 1,
    id: o.id,
    at: o.at,
    round,
    ...(o.partial ? { partial: true } : {}),
    who: o.who,
    step: o.step as ReviewStep,
    text: clip(typeof o.text === 'string' ? o.text : '', REVIEW_TEXT_MAX),
    ...(pictures?.length ? { pictures } : {}),
    ...(Object.keys(trends).length ? { trends } : {}),
    ...(typeof o.outcome === 'string' ? { outcome: o.outcome.slice(0, 40) } : {}),
    ...(o.final ? { final: true } : {}),
    ...(typeof o.by === 'string' && o.by.trim() ? { by: clip(o.by.trim(), REVIEW_BY_MAX) } : {})
  }
}

// One JSON line per record; a damaged or unknown line is skipped (older and newer Evani.Apps share the folder).
export function parseReviewRecords(text: string): ReviewRecord[] {
  const out: ReviewRecord[] = []
  const ids = new Set<string>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let rec: ReviewRecord | null = null
    try {
      rec = cleanReviewRecord(JSON.parse(line))
    } catch {
      rec = null
    }
    if (!rec || ids.has(rec.id)) continue
    ids.add(rec.id)
    out.push(rec)
    if (out.length >= REVIEW_RECORDS_MAX) break
  }
  return out
}

// ---- Words ----

export const REVIEW_BOX_TITLE = `${QQ_LABEL} visual review`
export const roundName = (r: Pick<ReviewRecord, 'round' | 'partial'>): string => (r.partial ? 'Early look' : `Review round ${r.round}`)
export const REVIEW_STEP_WORDS: Record<ReviewStep, string> = { ask: 'asked for a review', brief: 'what it was shown', reply: 'what it found', 'second-look': 'second look', result: 'result' }
// "Reviewer (GPT-6.1 Sol on Snoaper OpenAI (OpenAI)) · Review round 2" / "Reviewer · Review round 2" / "Helper · Early look"
export const reviewHead = (r: Pick<ReviewRecord, 'who' | 'round' | 'partial' | 'by'>): string =>
  `${r.who === 'reviewer' ? (r.by ? `Reviewer (${r.by})` : 'Reviewer') : 'Helper'} · ${roundName(r)}`
// A reviewer's name as the thread shows it: its label, and "(OpenAI)" for one on an OpenAI account, so the owner can tell
// a review on his ChatGPT subscription from one on Claude at a glance.
export function reviewerName(spec: { label?: string; engine?: string; model?: string } | undefined): string | undefined {
  const label = (spec?.label || spec?.model || '').trim()
  if (!label) return undefined
  return clip(spec?.engine === 'codex' && !/openai|chatgpt/i.test(label) ? `${label} (OpenAI)` : label, REVIEW_BY_MAX)
}

const TREND_WORDS: Record<ReviewTrend, string> = { first: 'First look', better: 'Progressing', same: 'No change', worse: 'Regressed' }

// What a picture's caption says: once the reviewer has answered, its trend for that view ("Progressing: Front view ·
// ours", read by the same progress note as a helper's own pictures: threadMedia.ts pictureVerdict); before that, or for
// last round's pictures, what it is.
// A reference photo is the target, not the work: it has no trend, and its caption is its own label (never a render's).
export function reviewPictureCaption(p: ReviewPicture, trends: Record<string, ReviewTrend> | undefined): string {
  if (p.earlier) return `Last round: ${p.label}`
  if (p.role === 'reference') return p.label
  const t = p.view ? trendOf(trends, p.view) : undefined
  return t ? `${TREND_WORDS[t]}: ${p.label}` : p.label
}

const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
function trendOf(trends: Record<string, ReviewTrend> | undefined, view: string): ReviewTrend | undefined {
  if (!trends) return undefined
  if (trends[view]) return trends[view]
  const want = norm(view)
  return Object.entries(trends).find(([k]) => norm(k) === want)?.[1]
}

// ---- What each step says (written by the review loop: qqLoopCore.ts) ----

const SEVERITY: Record<QQVisualFinding['severity'], string> = { high: 'Big problem', medium: 'Smaller problem', low: 'Polish' }
const SURE: Record<QQVisualFinding['confidence'], string> = { high: 'sure', medium: 'fairly sure', low: 'not sure' }
const oneLine = (s: string, max = 600) => clip(s.replace(/\s+/g, ' ').trim(), max)

// The reviewer's answer, in plain Markdown: its verdict, what it says overall, each view's trend and each finding.
export function reviewReplyText(reply: Pick<QQVisualReply, 'verdict' | 'views' | 'findings' | 'summary' | 'numbers_explained' | 'upgrade_brief'>): string {
  const lines: string[] = [`**Verdict: ${reply.verdict === 'pass' ? 'looks right' : 'needs work'}**`]
  if (reply.summary?.trim()) lines.push('', oneLine(reply.summary, 2000))
  const views = reply.views.filter((v) => v.reviewed)
  if (views.length) {
    lines.push('', 'Views:')
    for (const v of views) lines.push(`- ${oneLine(v.name, 200)}: ${v.trend ? TREND_WORDS[v.trend].toLowerCase() : 'looked at'}`)
  }
  if (reply.findings.length) {
    lines.push('', 'Findings:')
    for (const f of reply.findings.slice(0, 20)) {
      const where = [f.panel, f.region].map((x) => x.trim()).filter(Boolean).join(' · ')
      lines.push(`- **${SEVERITY[f.severity]}**${where ? ` (${oneLine(where, 200)})` : ''}: ${oneLine(f.seen)}${f.expected?.trim() ? ` Expected: ${oneLine(f.expected)}` : ''} _(${SURE[f.confidence]})_`)
    }
  } else lines.push('', 'No findings.')
  for (const n of (reply.numbers_explained ?? []).slice(0, 10)) lines.push(`- ${oneLine(n.number, 200)}: ${oneLine(n.visible_cause)}`)
  // Its upgrade brief (QQ-08), whole: the owner reads it here, headings and lists drawn as a document.
  if (reply.upgrade_brief) lines.push('', qqUpgradeBriefMarkdown(reply.upgrade_brief))
  return lines.join('\n')
}

// A reviewer's answer with an upgrade brief is shown whole in the box, not cut to a preview (ThreadReviewBox.tsx).
export const reviewShowsWhole = (r: Pick<ReviewRecord, 'step' | 'text'>): boolean => r.step === 'reply' && r.text.includes(`### ${QQ_UPGRADE_HEADING}`)

// The confirming look: which findings a fresh reviewer could see too. `kept` undefined: it couldn't run.
export function reviewSecondLookText(checked: readonly Pick<QQVisualFinding, 'id' | 'seen'>[], kept: ReadonlySet<string> | undefined): string {
  if (!kept) return `A fresh reviewer was asked to check ${checked.length} finding${checked.length === 1 ? '' : 's'} but couldn't answer, so they stand unconfirmed.`
  const yes = checked.filter((f) => kept.has(f.id))
  const no = checked.filter((f) => !kept.has(f.id))
  const lines = [`A fresh reviewer checked ${checked.length} finding${checked.length === 1 ? '' : 's'}: saw ${yes.length}, couldn't see ${no.length}.`]
  for (const f of no.slice(0, 10)) lines.push(`- Set aside: ${oneLine(f.seen, 300)}`)
  return lines.join('\n')
}

// Whether a result ends the Visual review (the box folds), or the helper comes back for another round.
export const reviewResultFinal = (kind: string, final: boolean): boolean => final || kind === 'pass' || kind === 'capped' || kind === 'stopped'

// ---- In the transcript ----

// What a `review` transcript entry carries besides its text (the pictures also become its media: mediaOfReview).
export interface ReviewEntryInfo {
  who: ReviewWho
  step: ReviewStep
  round: number
  partial?: boolean
  pictures?: ReviewPicture[]
  trends?: Record<string, ReviewTrend>
  outcome?: string
  final?: boolean
  by?: string
}

export function reviewEntryOf(r: ReviewRecord): Omit<TranscriptEntry, 'index'> {
  return {
    kind: 'review',
    id: `review:${r.id}`,
    time: r.at,
    text: r.text,
    label: `${reviewHead(r)}: ${REVIEW_STEP_WORDS[r.step]}`,
    review: {
      who: r.who,
      step: r.step,
      round: r.round,
      ...(r.partial ? { partial: true } : {}),
      ...(r.pictures ? { pictures: r.pictures } : {}),
      ...(r.trends ? { trends: r.trends } : {}),
      ...(r.outcome ? { outcome: r.outcome } : {}),
      ...(r.final ? { final: true } : {}),
      ...(r.by ? { by: r.by } : {})
    }
  }
}

// A review entry's pictures as thread media: each a picture with a path, keyed by it (the thread view loads it the same
// way as a helper's own: threadMediaCore.ts, with its kept copy once the file is gone).
export function mediaOfReview(e: Pick<TranscriptEntry, 'kind' | 'review'>): ThreadMediaItem[] {
  if (e.kind !== 'review' || !e.review?.pictures?.length) return []
  const out: ThreadMediaItem[] = []
  for (const p of e.review.pictures) {
    const full = p.file.replace(/\\/g, '/')
    const key = `image:${full.toLowerCase()}`
    if (out.some((o) => o.key === key)) continue
    out.push({ key, kind: 'image', label: p.label, path: full, markdown: true })
  }
  return out
}

// ---- In the thread view ----

export type ThreadTimelineItem =
  | { type: 'message'; row: TranscriptEntry }
  | {
      type: 'review'
      key: string
      rows: TranscriptEntry[] // its review entries and the helper's updates while it ran, in time order
      running: boolean
      rounds: number // full rounds it has had
      outcome?: string // its last result
      by?: string // the AI that reviewed it (its latest reviewer step's), when known
      start: number
      end?: number
    }

// The helper's updates and its review entries in time order; each Visual review (from its first step to the result that
// ends it) is one box, and the helper's updates while it ran go inside it. `working`: the helper still runs (a review
// that never ended in a stopped helper is not "running").
export function threadTimeline(messages: readonly TranscriptEntry[], reviews: readonly TranscriptEntry[], working: boolean): ThreadTimelineItem[] {
  const sorted = reviews.filter((r) => r?.kind === 'review' && r.review).slice().sort((a, b) => a.time - b.time || a.index - b.index)
  type Box = Extract<ThreadTimelineItem, { type: 'review' }>
  const boxes: Box[] = []
  let open: Box | null = null
  for (const r of sorted) {
    if (!open) {
      open = { type: 'review', key: r.id, rows: [], running: true, rounds: 0, start: r.time }
      boxes.push(open)
    }
    open.rows.push(r)
    if (!r.review!.partial && r.review!.round > open.rounds) open.rounds = r.review!.round
    if (r.review!.step === 'result') open.outcome = r.review!.outcome
    if (r.review!.who === 'reviewer' && r.review!.by) open.by = r.review!.by
    if (r.review!.final) {
      open.running = false
      open.end = r.time
      open = null
    }
  }
  if (open && !working) open.running = false
  // Updates with no time keep their place after the one before.
  let last = 0
  const timed = messages.map((m) => ((last = Math.max(last, m.time || 0)), { m, t: last }))
  const items: { item: ThreadTimelineItem; t: number; order: number }[] = []
  for (const { m, t } of timed) {
    const box = boxes.find((b) => t >= b.start && (b.end === undefined ? true : t <= b.end))
    if (box) box.rows.push(m)
    else items.push({ item: { type: 'message', row: m }, t, order: 0 })
  }
  for (const b of boxes) {
    b.rows.sort((x, y) => x.time - y.time || (x.kind === 'review' ? 0 : 1) - (y.kind === 'review' ? 0 : 1) || x.index - y.index)
    items.push({ item: b, t: b.start, order: 1 })
  }
  // A box goes after an update of the same moment; otherwise by time, then as they came.
  return items.sort((a, b) => a.t - b.t || a.order - b.order).map((x) => x.item)
}

// The pictures of one review entry for the thread view, captioned with the round's trends (its reply, in the same box).
export function reviewPictures(row: TranscriptEntry, box: readonly TranscriptEntry[]): ThreadMediaShown[] {
  return reviewPictureRows(row, box).flatMap((r) => r.pictures)
}

// The heading over the reference photos in a review step (the owner's chosen words, 2026-11-04), and over the work's own
// renders when both kinds are there.
export const REVIEW_TARGET_HEADING = 'Target (reference photo)'
export const REVIEW_RENDERS_HEADING = 'Our renders'

export interface ReviewPictureRow {
  kind: 'target' | 'renders' | 'all'
  heading?: string
  pictures: ThreadMediaShown[]
}

// One review step's pictures in rows: the reference photos first, in their own row under REVIEW_TARGET_HEADING, then the
// renders. Grouped only by the role each picture was handed in with; a step with no reference (and every record written
// before roles existed) is one plain row, exactly as before.
export function reviewPictureRows(row: TranscriptEntry, box: readonly TranscriptEntry[]): ReviewPictureRow[] {
  const info = row.review
  if (!info?.pictures?.length) return []
  const trends: Record<string, ReviewTrend> = {}
  for (const r of box) if (r.kind === 'review' && r.review?.step === 'reply' && r.review.round === info.round && !!r.review.partial === !!info.partial) Object.assign(trends, r.review.trends)
  // Each picture is matched to its own record by its path (the first record of a path, as its media item is), so a
  // caption is always that picture's own.
  const byPath = new Map<string, ReviewPicture>()
  for (const p of info.pictures) {
    const k = p.file.replace(/\\/g, '/').toLowerCase()
    if (!byPath.has(k)) byPath.set(k, p)
  }
  const shown = (row.media ?? mediaOfReview(row)).flatMap((item) => {
    const p = item.path ? byPath.get(item.path.toLowerCase()) : undefined
    return p ? [{ item: { ...item, label: reviewPictureCaption(p, trends), entry: row.index } as ThreadMediaShown, reference: p.role === 'reference' }] : []
  })
  if (!shown.length) return []
  const targets = shown.filter((s) => s.reference).map((s) => s.item)
  if (!targets.length) return [{ kind: 'all', pictures: shown.map((s) => s.item) }]
  const renders = shown.filter((s) => !s.reference).map((s) => s.item)
  return [{ kind: 'target', heading: REVIEW_TARGET_HEADING, pictures: targets }, ...(renders.length ? [{ kind: 'renders' as const, heading: REVIEW_RENDERS_HEADING, pictures: renders }] : [])]
}

// The box's one-line heading: "Visual review · 2 rounds · Passed" / "Visual review · round 2 running".
const OUTCOME_WORDS: Record<string, string> = { pass: 'Passed', capped: 'Used every round', fix: 'Changes asked for', skipped: "Couldn't run", paused: 'Paused', stopped: 'Stopped', partial: 'Early look done', not_counted: 'Not counted' }
export function reviewBoxLine(b: Extract<ThreadTimelineItem, { type: 'review' }>): string {
  const rounds = b.rounds ? `${b.rounds} round${b.rounds === 1 ? '' : 's'}` : 'early look'
  const by = b.by ? ` · by ${b.by}` : ''
  if (b.running) return `${REVIEW_BOX_TITLE} · ${b.rounds ? `round ${b.rounds}` : 'early look'} running${by}`
  return `${REVIEW_BOX_TITLE} · ${rounds}${b.outcome ? ` · ${OUTCOME_WORDS[b.outcome] ?? b.outcome}` : ''}${by}`
}
