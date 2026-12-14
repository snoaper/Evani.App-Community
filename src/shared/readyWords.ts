// What a "ready to check" card says, and what it shows. Evani.App is for
// non-technical people, so every ready card leads with three plain lines:
//
//   What's different   what now behaves differently for the user ("The Save
//                      button now keeps your draft"), never "I rewrote the JS"
//   What to check      only something they can see or try (a screen, a page, a
//                      game, a picture, a document); never a log, a script, code
//                      or a folder of files. Never filler: with nothing concrete
//                      to try the row is left out and the card says plainly why
//                      (src/shared/readyState.ts: what the card asks, its buttons).
//   What it means      what it means for the user or the people who use their app
//
// Where the words come from, best first: the worker's own report (its "For you"
// lines, see src/shared/workerReport.ts), the small model's rewrite
// (src/main/askUserCore.ts), then plain words Evani.App writes itself. Each line
// goes through the plain-words guard (src/shared/plainWords.ts); one that gives
// itself away as technical is replaced, never shown. The file counts, commits
// and code files stay on the card, tucked into "Details".
//
// What it shows: when the work has something to see, the card's main button opens
// it (never by itself): changed web pages side by side, an app's before and after
// in App Studio, or a page or game in the Browser tab (src/shared/reviewTarget.ts
// decides between those two). Nothing to see: the plain lines only.
//
// Pure: shared by the main process, the window and the tests (tests/readyWords.test.mjs).

import { isPlainText, plainOr, sentencesOf } from './plainWords'
import { isGenericCheck, readyStageView, saysNothingNew, withoutRepeats, type ReadyStageView, type ReadyWhere } from './readyState'
import { isDevServerUrl } from './cardLinks'
import { chooseReviewTarget } from './reviewTarget'
import { visualSummary, type VisualCard } from './visualReview'
import { isPrimaryKind, type CardFiles } from './cardFiles'

export interface ReadyWords {
  changed: string // what now behaves differently for the user (one or two sentences)
  check: string // what to look at or try, in plain words
  impact: string // what it means for the user or their app's users
  from: 'report' | 'rewrite' | 'fallback' // where the words came from (the best of them)
}

type Lines = Omit<ReadyWords, 'from'>
const FIELDS: (keyof Lines)[] = ['changed', 'check', 'impact']

// The labels a worker's report uses for them (workerReport.ts asks for exactly these).
export const READY_LABELS: Record<keyof Lines, string> = {
  changed: "What's different",
  check: 'What to check',
  impact: 'What it means'
}

// The labels as written, and close variants.
const LABEL_RES: [keyof Lines, RegExp][] = [
  ['changed', /^(?:what'?s different|what is different|what changed(?: for (?:you|the user))?|what'?s new)$/i],
  ['check', /^(?:what to check|what to try|to check|how to check it)$/i],
  ['impact', /^(?:what it means(?: for (?:you|the user|your users))?|what this means(?: for (?:you|the user))?|why it matters|impact)$/i]
]

const MAX = { changed: 300, check: 280, impact: 220 }

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, '')}…`
}

const firstSentences = (text: string, n: number) => sentencesOf(text).slice(0, n).join(' ')

// The "For you" lines in a worker's report, as written (unchecked).
export function reportLines(report: string | undefined | null): Partial<Lines> {
  const out: Partial<Lines> = {}
  let fenced = false
  for (const raw of String(report ?? '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const hit = labelled(raw)
    if (hit && !out[hit.field]) out[hit.field] = hit.text
  }
  return out
}

// One report line as "label: text", when the label is one of the card's.
function labelled(raw: string): { field: keyof Lines; text: string } | null {
  const line = raw
    .trim()
    .replace(/^([-*+]|\d+[.)])\s+/, '')
    .replace(/\*\*|__/g, '')
    .replace(/[’‘]/g, "'")
    .trim()
  const m = /^([^:]{3,40}):\s*(.+)$/.exec(line)
  if (!m || !m[2].trim()) return null
  const label = m[1].trim()
  const hit = LABEL_RES.find(([, re]) => re.test(label))
  return hit ? { field: hit[0], text: m[2].trim() } : null
}

// A report line that's one of the card's plain lines (so "What to check: … Does it look
// right?" isn't taken for a question that stops the thread, attentionCore.ts).
export const isReadyLine = (line: string): boolean => labelled(line) !== null

// Each line checked by the guard and trimmed; a line that isn't plain is left out ('').
// What to check is all or nothing (see plainOr).
export function guardLines(lines: Partial<Lines>): Lines {
  return {
    changed: clip(plainOr(firstSentences(lines.changed ?? '', 2), ''), MAX.changed),
    // Filler ("Here's what happened. Is it what you wanted?") tells the user nothing: left out.
    check: isGenericCheck(lines.check) ? '' : clip(plainOr(firstSentences(lines.check ?? '', 2), '', true), MAX.check),
    impact: clip(plainOr(firstSentences(lines.impact ?? '', 1), ''), MAX.impact)
  }
}

// ---- Plain words Evani.App writes itself (when nothing better is in) ----

export interface ReadyFacts {
  title: string // the thread's task
  visual?: VisualCard | null
  previewUrl?: string // a dev-server page that answered when the card was made
  studioApp?: { id: string; name: string } | null
  vibedeck?: boolean // the project is Evani.App itself
  report?: string // its report, for a plain first sentence
}

// The old wording for "nothing to see". It told the user nothing, so it's never shown
// now (isGenericCheck, readyState.ts); kept so older reports and cards are recognised.
export const NOTHING_TO_SEE = "Here's what happened. Is it what you wanted?"

// The report's first plain sentence that says what was done (not a question, a
// heading, one of the labelled lines, a file list), or ''.
export function reportLead(report: string | undefined | null): string {
  let fenced = false
  for (const raw of String(report ?? '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced || labelled(raw) || /^\s*(#|>|\|)/.test(raw)) continue
    const line = raw
      .trim()
      .replace(/^([-*+]|\d+[.)])\s+/, '')
      .replace(/\*\*|__/g, '')
      .trim()
    if (line.length < 20 || /:$/.test(line)) continue
    const sentence = sentencesOf(line).find((s) => s.length >= 20 && !/\?["”')]*$/.test(s) && isPlainText(s) && !/^(verified|tested|checked|files?)\b/i.test(s))
    if (sentence) return clip(/[.!]$/.test(sentence) ? sentence : `${sentence}.`, MAX.changed)
  }
  return ''
}

export function fallbackWords(f: ReadyFacts): ReadyWords {
  const title = f.title.replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '')
  const changed = reportLead(f.report) || (title && isPlainText(title) ? `“${clip(title, 160)}” is done.` : 'The work is finished.')
  const preview = readyPreviewOf({ source: 'ready', thread: f.title, visual: f.visual ?? undefined, previewUrl: f.previewUrl, studioApp: f.studioApp ?? undefined })
  const app = f.studioApp?.name && isPlainText(f.studioApp.name) ? f.studioApp.name : 'the app'
  // Nothing to open: no made-up line; the card says what you can do (readyState.ts).
  const check = !preview
    ? ''
    : preview.kind === 'browser'
      ? `Try it in the Browser tab (${preview.url}). Does it work the way you wanted?`
      : preview.review === 'pages'
        ? 'Look at the changed pages before and after, side by side. Do they look right?'
        : `Look at ${app} before and after in App Studio. Does it look and work the way you wanted?`
  // Only when it says something: when it can be tried is the card's own note (readyState.ts).
  const impact = preview && !f.vibedeck ? 'This is what the people who use it will see.' : ''
  return { changed, check, impact, from: 'fallback' }
}

// `next`'s lines where it has them, `base`'s for the rest.
export function mergeWords(next: Partial<Lines>, base: ReadyWords, from: ReadyWords['from']): ReadyWords {
  const out = { ...base }
  let used = 0
  for (const k of FIELDS) {
    const v = next[k]?.trim()
    if (v) {
      out[k] = v
      used++
    }
  }
  return used ? { ...out, from } : out
}

// A card's words from its thread's report: the report's own plain lines, else ours.
// from 'report' only when all three are there and plain (then no rewrite is needed); a
// "What to check" that was only filler counts as there (the card leaves that row out).
export function readyWordsFor(report: string, facts: ReadyFacts): ReadyWords {
  const fallback = fallbackWords({ ...facts, report })
  const raw = reportLines(report)
  const lines = guardLines(raw)
  const complete = FIELDS.every((k) => lines[k] || (k === 'check' && raw.check !== undefined && isGenericCheck(raw.check)))
  return mergeWords(lines, fallback, complete ? 'report' : 'fallback')
}

// ---- What the card offers to open ----

export type ReadyPreview = { kind: 'compare'; review: 'pages' | 'studio' } | { kind: 'browser'; url: string } | null

export interface PreviewInput {
  source?: string
  thread: string
  visual?: VisualCard
  previewUrl?: string
  studioApp?: { id: string; name: string }
  plain?: { changed?: string }
  cameBack?: unknown // came back after Restart & update: its dev-server page is gone (cardLinks.readyBrowserUrls)
}

// Something to see: changed web pages side by side; an app's screens in App Studio
// (or, for a game or 3D scene, its page in the Browser tab, as reviewTarget.ts
// decides for studio_review); a page on a dev server that answered. Else nothing.
export function readyPreviewOf(r: PreviewInput): ReadyPreview {
  if (r.source !== 'ready') return null
  const url = r.previewUrl && !r.cameBack && isDevServerUrl(r.previewUrl) ? r.previewUrl : undefined
  if (r.visual?.review === 'pages') return { kind: 'compare', review: 'pages' }
  if (r.visual?.review === 'studio') {
    const target = chooseReviewTarget({ appName: r.studioApp?.name, note: `${r.thread} ${r.plain?.changed ?? ''}` })
    if (url && target.primary === 'browser') return { kind: 'browser', url }
    return { kind: 'compare', review: 'studio' }
  }
  return url ? { kind: 'browser', url } : null
}

// ---- The card ----

export interface ReadyCardInput extends PreviewInput {
  question: string
  original: { question: string; context?: string }
  files?: number
  vibedeck?: boolean
  where?: ReadyWhere // where its changes are (readyState.ts)
  createdAt?: number
  later?: { at: number } // you chose Check after restart
}

// What the window knows that the card doesn't: Restart & update's state, and
// whether the card lists files to open.
export interface ReadyCardContext {
  updatePending?: boolean | null
  runningBuiltAt?: number
  outputs?: boolean
}

export interface ReadyCardView {
  changed: string
  check: string // '' when there's nothing concrete to try (the row is left out)
  impact: string
  mixed?: string // another thread's edits may show in the comparison
  details: string[] // the technical side, for "Details" (files, commits)
  stage: ReadyStageView // what it asks of you now, and its one plain note (readyState.ts)
}

// What a ready card shows. Cards from before the plain lines existed (no `plain`)
// get them from their report and their old question, through the same guard.
export function readyCardView(r: ReadyCardInput & { plain?: ReadyWords }, ctx: ReadyCardContext = {}): ReadyCardView {
  const facts: ReadyFacts = { title: r.thread, visual: r.visual, previewUrl: r.previewUrl, studioApp: r.studioApp, vibedeck: r.vibedeck, report: r.original.context }
  const fallback = fallbackWords(facts)
  let words: ReadyWords
  if (r.plain) {
    words = mergeWords(guardLines(r.plain), fallback, r.plain.from)
  } else {
    // An older card: its question was what to check.
    const lines = guardLines({ ...reportLines(r.original.context), ...(r.question ? { check: r.question } : {}) })
    words = mergeWords(lines, fallback, 'fallback')
  }
  const details: string[] = []
  if (r.visual) details.push(visualSummary(r.visual))
  else if (r.files) details.push(`${r.files} file${r.files === 1 ? '' : 's'} changed, not committed yet.`)
  const others = r.visual?.scope === 'mixed' ? (r.visual.others?.length ?? 0) : 0
  const stage = readyStageView({
    vibedeck: r.vibedeck,
    where: r.where,
    preview: !!readyPreviewOf(r) || !!ctx.outputs,
    check: words.check,
    updatePending: ctx.updatePending,
    runningBuiltAt: ctx.runningBuiltAt,
    createdAt: r.createdAt ?? 0,
    later: !!r.later,
    nothingNew: saysNothingNew(words.changed)
  })
  return {
    changed: words.changed,
    check: stage.showCheck ? words.check : '',
    impact: withoutRepeats(words.impact, stage.note),
    stage,
    ...(others
      ? { mixed: `${others === 1 ? 'Another thread' : `${others} other threads`} also changed some of these pages, so the comparison may show some of their edits too.` }
      : {}),
    details
  }
}

// "What to check" on a ready card: what the user can open, watch or listen to.
// Logs, notes and code go into Details (never asked of the user).
export function splitCardFiles(files: CardFiles | null | undefined): { shown: CardFiles | null; tucked: CardFiles | null } {
  if (!files?.files.length) return { shown: null, tucked: null }
  const shown = files.files.filter((f) => isPrimaryKind(f.kind))
  const tucked = files.files.filter((f) => !isPrimaryKind(f.kind))
  return {
    shown: shown.length ? { ...files, files: shown } : null,
    tucked: tucked.length ? { ...files, files: tucked } : null
  }
}
