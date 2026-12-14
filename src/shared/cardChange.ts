// An update or deploy approval says what changes and shows it: the Evani Bible's ASK-22 (the owner's rule of 2026-11-15;
// his words are in its entry, src/shared/bible/cards.ts).
//
// A decision card that asks the owner to approve an update or deploy (its headline: "Allow updating the test site …?",
// "Should I deploy …?") must carry:
//
//   changes   one plain sentence: what will be different for him            (on the card's face, above the choices)
//   before    what it is like now: one plain line, and a picture or a page when the change has one
//   after     what it will be like: the same, taken from the fix itself (see ASK-22)
//   details   technical detail (changed files, routes, a dry run's result): only under the card's closed Details
//
// Before and after are shown side by side in one expandable viewer inside the chat thread (the chat's own viewer,
// ChatEmbedView.tsx: the pictures, or the two lines when there is no picture). A card without them is refused back to
// the asker with what to add (askUserControl.ts for ask_user, attentionCore.ts decisionFromReport for a report's
// Decision block). Pure: no Electron, no DOM. tests/cardChange.test.mjs.

import type { ChatEmbed } from './chatEmbeds'
import { visibleTextProblems } from './cardContract'
import { isApprovalCard } from './decisionRule'

export const CHANGE_LIMITS = { summary: 240, side: 200, details: 4000, picture: 1000 } as const

// One side of the before/after: a plain line, and a picture file in the project or a page address. Pictures are data:
// the card shows Evani.App's own copy in the viewer, never the path.
export interface ChangeSide {
  text?: string
  picture?: string
}

// What an update or deploy approval card carries (AskRequest.change).
export interface CardChange {
  summary: string // "What changes", in plain words
  before: ChangeSide
  after: ChangeSide
  // The viewer: Before and After side by side, in the chat's own embed store (src/main/cardChangeCore.ts). Unset only
  // when it could not be kept (the card still shows both lines).
  embed?: ChatEmbed
}

export const CHANGE_WORDS = {
  label: 'What changes',
  before: 'Before',
  after: 'After',
  viewerTitle: 'Before and after'
} as const

const text = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(text) : [])

// The words that make an approval an update or a deploy, in its headline only (the action, or the question).
const UPDATE_WORDS =
  /\b(?:updat(?:e|es|ed|ing)|upgrad(?:e|es|ed|ing)|(?:re)?deploy(?:s|ed|ing|ment)?|publish(?:es|ed|ing)?|releas(?:e|es|ed|ing)|roll(?:s|ed|ing)?\s+out|rollout|ship(?:s|ped|ping)?|migrat(?:e|es|ed|ing|ion)|go(?:es|ing)?\s+live|(?:put|push|puts|pushing|putting)\b.{0,40}\blive)\b/i

export interface ChangeArgs {
  action?: unknown
  question?: unknown
  reason?: unknown
  options?: unknown
  option_descriptions?: unknown
  changes?: unknown
  before?: unknown
  after?: unknown
  details?: unknown
}

// Does this card ask the owner to approve an update or a deploy?
export function isUpdateApproval(args: ChangeArgs): boolean {
  const headline = text(args.action) || text(args.question)
  if (!headline || !UPDATE_WORDS.test(headline)) return false
  if (text(args.action)) return true
  return isApprovalCard({ question: text(args.question), reason: text(args.reason), options: list(args.options), option_descriptions: list(args.option_descriptions) } as Parameters<typeof isApprovalCard>[0])
}

// A side as given (anything): its plain line and picture, trimmed; null when it isn't an object.
export function sideOf(raw: unknown): ChangeSide | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const t = text(r.text)
  const p = typeof r.picture === 'string' ? r.picture.trim() : ''
  return { ...(t ? { text: t } : {}), ...(p ? { picture: p } : {}) }
}

// The message a refused card's asker gets: what to add, with the example the owner gave.
export const CHANGE_HOW =
  'To fix it: give changes, a single plain sentence saying what will be different for him. ' +
  'Give before and after, each with text: one plain line each (say, "It says Not found." then "It opens your page."). ' +
  'If there is something to see, each also gets picture (a screenshot in the project, or a page address); the after picture is taken from the fix itself (its preview, a local run or the test stage), never drawn or made up. ' +
  'File names, routes and dry-run results go in details: he sees those only if he opens Details. (ASK-22)'

// What an update or deploy approval is missing ([] when it may be shown, or when it isn't one). Worded for the asker.
export function changeProblems(args: ChangeArgs, o: { report?: boolean } = {}): string[] {
  const out: string[] = []
  // The field names as the asker wrote them: ask_user's fields, or a report block's lines.
  const n = o.report
    ? { changes: 'a "Changes:" line (one plain sentence)', side: (s: string) => `a "${s === 'before' ? 'Before' : 'After'}:" line (one plain line, then | and a picture file or page address when the change has one)`, details: 'the "Details:" line' }
    : { changes: 'changes: one plain sentence', side: (s: string) => `${s}.text (one plain line) and, when the change has a page or picture, ${s}.picture`, details: 'details' }
  const given = text(args.changes)
  const before = sideOf(args.before)
  const after = sideOf(args.after)
  const anyGiven = !!given || !!before || !!after
  if (!isUpdateApproval(args) && !anyGiven) return []
  if (!given) out.push(`This card asks to approve an update or deploy, so it must say what changes (${n.changes}).`)
  else if (given.length > CHANGE_LIMITS.summary) out.push(`What changes is too long (at most ${CHANGE_LIMITS.summary} characters): one plain sentence.`)
  for (const p of visibleTextProblems(given)) out.push(`What changes ${p}: keep that under ${n.details}.`)
  const sides: [string, ChangeSide | null][] = [['before', before], ['after', after]]
  for (const [name, side] of sides) {
    if (!side || (!side.text && !side.picture)) {
      out.push(`It must show the ${name}: ${n.side(name)}.`)
      continue
    }
    if (side.text && side.text.length > CHANGE_LIMITS.side) out.push(`The ${name} line is too long (at most ${CHANGE_LIMITS.side} characters).`)
    for (const p of visibleTextProblems(side.text)) out.push(`The ${name} line ${p}: keep that under ${n.details}.`)
    if (side.picture && side.picture.length > CHANGE_LIMITS.picture) out.push(`The ${name} picture's place is too long.`)
  }
  // A picture on one side only still needs the other side's words: the owner compares like with like.
  if (before && after && !!before.picture !== !!after.picture && !(before.text && after.text)) {
    out.push('Only one side has a picture: give a picture for both, or a plain line for both.')
  }
  const details = typeof args.details === 'string' ? args.details : ''
  if (details.length > CHANGE_LIMITS.details) out.push(`The details are too long (at most ${CHANGE_LIMITS.details} characters).`)
  if (!out.length) return []
  return [...new Set(out)]
}

// The refusal for the asker: its problems and how to fix them.
export function changeRefusal(problems: readonly string[]): string {
  return `No card was created. ${problems.map((p, i) => `${i + 1}. ${p}`).join(' ')} ${CHANGE_HOW}`
}

// The card's change from checked args (null when it carries none). The embed is added by the main process.
export function changeOf(args: ChangeArgs): CardChange | null {
  const summary = text(args.changes)
  const before = sideOf(args.before)
  const after = sideOf(args.after)
  if (!summary || !before || !after) return null
  return { summary, before, after }
}

// The viewer's item title for one side: "Before", or "Before: <its line>" beside a picture (the line is the caption).
export function sideTitle(which: 'before' | 'after', side: ChangeSide): string {
  const label = which === 'before' ? CHANGE_WORDS.before : CHANGE_WORDS.after
  return side.picture && side.text ? `${label}: ${side.text}` : label
}

// The note a side without a picture shows in the viewer (Markdown).
export function sideNote(which: 'before' | 'after', side: ChangeSide): string {
  return `**${which === 'before' ? CHANGE_WORDS.before : CHANGE_WORDS.after}**\n\n${side.text ?? ''}\n`
}

// A loose saved change (an older save, a hand-edited file): checked, or null.
export function parseCardChange(raw: unknown): CardChange | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const summary = text(r.summary)
  const before = sideOf(r.before)
  const after = sideOf(r.after)
  if (!summary || !before || !after) return null
  return { summary, before, after, ...(r.embed && typeof r.embed === 'object' ? { embed: r.embed as ChatEmbed } : {}) }
}

// ---- A report's Decision block (ASK-04): "Changes:", "Before:" and "After:" lines ----
//   Changes: <one plain sentence>
//   Before: <one plain line> | <optional picture file or page address>
//   After: <one plain line> | <optional picture file or page address>

export function reportSide(line: string): ChangeSide {
  const m = /\s*\|\s*/.exec(line)
  const words = (m ? line.slice(0, m.index) : line).trim()
  const picture = m ? line.slice(m.index + m[0].length).trim() : ''
  return { ...(words ? { text: words } : {}), ...(picture ? { picture } : {}) }
}
