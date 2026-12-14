// Is a queued message still needed? Checked once, just before the queue
// (queue.ts) hands it to the orchestrator. If what it asks for was already
// done, or you cancelled or repeated it since, it's held as "skipped" with a
// short reason and a Send it anyway button (QueueSkippedNote.tsx) instead of
// being sent. It never asks you. When in doubt, it sends.
//
// Only your own messages queued from the chat's message box are checked
// (QueuedMessage.check): never steers ("send now"), card answers, Evani.App's
// notices, relays, handovers, confirmed briefs or anything with pictures.
//
// How it decides, cheapest first:
//   1. A later message of yours cancels it ("never mind", "scratch that", right
//      after it in the queue, or naming what it asked for)          -> skip
//   2. You sent or queued the same request again afterwards          -> skip
//   3. Nothing finished since it was queued that looks like it       -> send
//      (no model call: most checks cost nothing)
//   4. A finished thread, a commit or a Next step done since then looks like
//      it: one small model call (Haiku, no tools, a short time limit) with the
//      message and a compact list of that evidence. Only "already_done" or
//      "no_longer_needed" that cites one of the listed items skips;
//      anything else, an error or the time limit                     -> send
//
// Plain logic with everything it touches passed in (tests/queueCheck.test.mjs);
// queueCheck.ts gathers the evidence and runs the model.

import type { QueuedMessage } from '../shared/types'
import { parseEngineered } from '../shared/promptEngineer'
import { parseForwarded } from '../shared/handoff'

export const CHECK_TIMEOUT_MS = 15_000

// What happened since the message was queued (each list oldest or newest first, either).
export interface CheckEvidence {
  commits: { hash: string; subject: string; files: string[]; at: number }[]
  threads: { title: string; summary: string; endedAt: number }[] // finished since
  steps: { title: string; detail?: string; doneAt: number }[] // Next steps marked done since
  // Your messages after it: sent (queued false) or still waiting in the queue behind it.
  later: { text: string; at: number; queued: boolean }[]
}

export type Verdict = 'still_needed' | 'already_done' | 'no_longer_needed' | 'unsure'
export interface ModelVerdict {
  verdict: Verdict
  reason: string
  evidence: string
}

export type SendWhy = 'not-checked' | 'nothing-since' | 'no-match' | 'still-needed' | 'unsure' | 'model-failed' | 'uncited'
export type CheckOutcome =
  | { action: 'send'; why: SendWhy }
  | { action: 'skip'; by: 'cancel' | 'duplicate' | 'model'; reason: string }

// ---- Which messages are checked ----

// Evani.App's own messages and relays start with a tag ("[User → thread …]",
// "Evani.App (test devices): …"); briefs and forwarded messages are recognised by their markers.
export function checkable(item: Pick<QueuedMessage, 'text' | 'images' | 'check' | 'checked'>): boolean {
  const text = item.text.trim()
  if (!item.check || item.checked || item.images.length || !text) return false
  if (text.startsWith('[') || /^(?:VibeDeck|Evani\.App)\b/.test(text) || text.startsWith('/')) return false
  return !parseEngineered(item.text) && !parseForwarded(item.text)
}

// ---- Words ----

const STOP = new Set(
  'the a an and or but to of in on at for with from by is are was were be been it its this that these those there here please can could would should will just also then than so if as do does did done make made get got let have has had into out up about some any all more most very really now still again too not no yes i me my we our you your they them their he she his her what which who when where why how one two new add use using want need like'.split(
    ' '
  )
)

// Lower-case content words, lightly stemmed (fixes/fixed/fixing -> fix).
export function words(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue
    let w = raw
    if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3)
    else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2)
    else if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2)
    else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
    if (!STOP.has(w)) out.add(w)
  }
  return out
}

const overlap = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w)).length
const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

// ---- 1. Cancelled by a later message ----

// At the start of the message or of a sentence, optionally after "actually" / "oh" / "ok".
const CANCEL =
  /(?:^|[.!?;\n]\s*)(?:(?:actually|oh|ok|okay|wait|sorry|hmm)[,.!\s]+)*(never\s*mind|nvm|scratch that|ignore (?:that|this|it|my (?:last|previous) (?:message|request|one)|the (?:last|previous) (?:message|request|one)|what i (?:said|asked))|forget (?:that|it|about)|disregard|cancel (?:that|this|it|my (?:last|previous)|the (?:last|previous)))\b/i

export function cancelledBy(text: string, later: CheckEvidence['later']): CheckEvidence['later'][number] | null {
  const mine = words(text)
  for (let i = 0; i < later.length; i++) {
    const l = later[i]
    const m = CANCEL.exec(l.text)
    if (!m || l.text.trim().split(/\s+/).length > 30) continue
    const rest = words(l.text.slice(0, m.index) + ' ' + l.text.slice(m.index + m[0].length))
    const shared = overlap(rest, mine)
    // It names what this message asked for ("never mind the login button colour").
    if (shared >= 2 && shared >= 0.6 * rest.size) return l
    // A bare "never mind" queued right behind it (a sent one is about the work going on then).
    if (rest.size <= 1 && l.queued && later.findIndex((x) => x.queued) === i) return l
  }
  return null
}

// ---- 2. Sent again ----

export function duplicateOf(text: string, later: CheckEvidence['later']): CheckEvidence['later'][number] | null {
  const mine = words(text)
  for (const l of later) {
    if (squash(l.text) === squash(text) && squash(text)) return l
    const theirs = words(l.text)
    if (mine.size < 3 || theirs.size < 3) continue
    const union = new Set([...mine, ...theirs]).size
    if (overlap(mine, theirs) / union >= 0.85) return l
  }
  return null
}

// ---- 3. Evidence that looks like it ----

export interface EvidenceLine {
  kind: 'thread' | 'commit' | 'step'
  label: string // the title or commit subject, as shown to the model and in the note
  at: number
  text: string // the line given to the model
  score: number
}

// Every piece of evidence as a line, best match first. `score` is 0 when it doesn't look related.
export function evidenceLines(text: string, e: Pick<CheckEvidence, 'commits' | 'threads' | 'steps'>, clock: (at: number) => string): EvidenceLine[] {
  const mine = words(text)
  const lower = text.toLowerCase()
  const score = (title: string, more = '') => {
    const t = words(title)
    const shared = overlap(mine, t)
    const titleHit = shared >= 2 && shared >= 0.5 * Math.min(mine.size, t.size) ? shared / Math.max(1, Math.min(mine.size, t.size)) : 0
    const m = words(more)
    const moreShared = overlap(mine, m)
    const moreHit = more && moreShared >= 3 && moreShared >= 0.5 * mine.size ? 0.5 * (moreShared / Math.max(1, mine.size)) : 0
    return Math.max(titleHit, moreHit)
  }
  const lines: EvidenceLine[] = []
  for (const t of e.threads) {
    lines.push({
      kind: 'thread',
      label: t.title,
      at: t.endedAt,
      text: `Finished task "${clip(t.title, 120)}" (${clock(t.endedAt)}): ${clip(t.summary || 'no report', 400)}`,
      score: score(t.title, t.summary)
    })
  }
  for (const c of e.commits) {
    // A file the message names (e.g. "Sidebar.tsx") that the commit changed.
    const named = c.files.some((f) => {
      const base = f.split('/').pop()!.toLowerCase()
      return base.length > 4 && lower.includes(base)
    })
    const s = score(c.subject)
    lines.push({
      kind: 'commit',
      label: c.subject,
      at: c.at,
      text: `Commit ${c.hash.slice(0, 7)} "${clip(c.subject, 120)}" (${clock(c.at)})${c.files.length ? `, files: ${c.files.slice(0, 6).join(', ')}${c.files.length > 6 ? ', …' : ''}` : ''}`,
      score: s || (named ? 0.4 : 0)
    })
  }
  for (const st of e.steps) {
    lines.push({
      kind: 'step',
      label: st.title,
      at: st.doneAt,
      text: `Next step marked done "${clip(st.title, 120)}" (${clock(st.doneAt)})${st.detail ? `: ${clip(st.detail, 200)}` : ''}`,
      score: score(st.title, st.detail)
    })
  }
  return lines.sort((a, b) => b.score - a.score || b.at - a.at)
}

// ---- 4. The model ----

export const CHECK_SYSTEM = `You check whether a message a user queued for their coding assistant is still needed, given what happened after they queued it. Reply with one JSON object only: {"verdict": "...", "reason": "...", "evidence": "..."}.
- "verdict": "already_done" only when a listed finished task, commit or done step clearly did exactly what the message asks for, with nothing left over. "no_longer_needed" only when the user's later messages or the finished work clearly make it pointless. Otherwise "still_needed", or "unsure" if you can't tell.
- Follow-ups, additions, changes to finished work, questions, requests to check, test, review, explain or report, anything only partly done, failed or just started: "still_needed" or "unsure". When in doubt: "unsure".
- "reason": one short plain sentence for the user, at most 20 words, no code or file names (for example "the login button fix was already finished").
- "evidence": the exact title or commit subject, as listed, that shows it. Empty unless the verdict is "already_done" or "no_longer_needed".`

export function checkPrompt(text: string, queuedAt: number, lines: EvidenceLine[], later: CheckEvidence['later'], clock: (at: number) => string): string {
  const parts = [`Queued at ${clock(queuedAt)}:`, '<message>', clip(text, 2000), '</message>', '', 'What happened since:']
  for (const l of lines.slice(0, 12)) parts.push(`- ${l.text}`)
  for (const l of later.slice(0, 5)) parts.push(`- User's later message (${l.queued ? 'queued after it' : clock(l.at)}): "${clip(l.text, 300)}"`)
  return parts.join('\n')
}

export function parseVerdict(raw: string): ModelVerdict | null {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const o = JSON.parse(raw.slice(start, end + 1))
    const verdict = o?.verdict
    if (!['still_needed', 'already_done', 'no_longer_needed', 'unsure'].includes(verdict)) return null
    return { verdict, reason: typeof o.reason === 'string' ? o.reason : '', evidence: typeof o.evidence === 'string' ? o.evidence : '' }
  } catch {
    return null
  }
}

// The listed item the model's evidence names (by its exact label, a commit hash, or most of its words).
export function citedLine(evidence: string, lines: EvidenceLine[]): EvidenceLine | null {
  const cited = squash(evidence)
  if (!cited) return null
  const exact = lines.find((l) => squash(l.label) && (cited.includes(squash(l.label)) || squash(l.label).includes(cited)))
  if (exact) return exact
  const hash = lines.find((l) => l.kind === 'commit' && /\b[0-9a-f]{7,}\b/.test(cited) && l.text.includes(cited.match(/\b[0-9a-f]{7,}\b/)![0].slice(0, 7)))
  if (hash) return hash
  const w = words(evidence)
  return lines.find((l) => {
    const lw = words(l.label)
    return lw.size >= 2 && overlap(w, lw) >= Math.max(2, 0.7 * lw.size)
  }) ?? null
}

const KIND_WORD: Record<EvidenceLine['kind'], string> = { thread: 'finished', commit: 'committed', step: 'marked done' }

// The note's reason: the model's words, then where it was done.
export function skipReason(verdict: ModelVerdict, line: EvidenceLine, clock: (at: number) => string): string {
  const said = clip(verdict.reason.replace(/[.\s]+$/, ''), 160) || (verdict.verdict === 'already_done' ? 'it was already done' : "it's no longer needed")
  return `${said} (“${clip(line.label, 80)}”, ${KIND_WORD[line.kind]} ${clock(line.at)})`
}

// ---- Putting it together ----

export interface CheckDeps {
  evidence(): Promise<CheckEvidence>
  // The small model: the system prompt and the prompt in, its reply text out.
  // null: no model here (e.g. a test copy without a stand-in): suggestive cases are sent.
  model: ((system: string, prompt: string) => Promise<string>) | null
  clock(at: number): string // e.g. "3:12 pm"
  timeoutMs?: number
  log?(message: string): void
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 1000)} s`)), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

export async function checkQueued(item: QueuedMessage, d: CheckDeps): Promise<CheckOutcome> {
  if (!checkable(item)) return { action: 'send', why: 'not-checked' }
  let e: CheckEvidence
  try {
    e = await d.evidence()
  } catch (err) {
    d.log?.(`Queued message check: no evidence (${(err as Error).message}); sending it.`)
    return { action: 'send', why: 'model-failed' }
  }
  const later = e.later.slice().sort((a, b) => Number(a.queued) - Number(b.queued) || a.at - b.at)

  const cancel = cancelledBy(item.text, later)
  if (cancel) return { action: 'skip', by: 'cancel', reason: `you cancelled it afterwards (“${clip(cancel.text, 60)}”)` }
  const again = duplicateOf(item.text, later)
  if (again) return { action: 'skip', by: 'duplicate', reason: `you ${again.queued ? 'queued' : 'sent'} the same request again afterwards` }

  if (!e.commits.length && !e.threads.length && !e.steps.length) return { action: 'send', why: 'nothing-since' }
  const lines = evidenceLines(item.text, e, d.clock)
  if (!lines.some((l) => l.score > 0)) return { action: 'send', why: 'no-match' }
  if (!d.model) return { action: 'send', why: 'model-failed' }

  let verdict: ModelVerdict | null
  try {
    verdict = parseVerdict(await withTimeout(d.model(CHECK_SYSTEM, checkPrompt(item.text, item.createdAt, lines, later, d.clock)), d.timeoutMs ?? CHECK_TIMEOUT_MS))
  } catch (err) {
    d.log?.(`Queued message check failed (${(err as Error).message}); sending it.`)
    return { action: 'send', why: 'model-failed' }
  }
  if (!verdict) return { action: 'send', why: 'model-failed' }
  if (verdict.verdict === 'still_needed') return { action: 'send', why: 'still-needed' }
  if (verdict.verdict === 'unsure') return { action: 'send', why: 'unsure' }
  const line = citedLine(verdict.evidence, lines)
  if (!line) return { action: 'send', why: 'uncited' }
  return { action: 'skip', by: 'model', reason: skipReason(verdict, line, d.clock) }
}

