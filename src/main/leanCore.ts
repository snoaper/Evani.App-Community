// "Keep workers lean" (docs/addins-proposal.md, add-in 1), the decisions.
//
// Every step a worker takes re-sends everything it has read, so long workers
// get slower and cost more with each call. Two parts:
//
//   Reading less   A whole-file Read of a very big file (over READ_LINES lines
//                  and READ_BYTES bytes) is refused once, with the file's
//                  outline (its main symbols and their line numbers) so the next
//                  Read can ask for the part it needs. Asking for the same whole
//                  file again goes through (no loops). Pictures, PDFs and
//                  notebooks are never refused; nor are ranged reads.
//   Handing over   At the nudge line the worker gets a note ("finish what you're
//                  delivering, about N left"); at the hand-over line its next step is refused
//                  with a request for a handoff note (what's done, what's left,
//                  which files are changed and which not yet, the line ranges
//                  that matter). The note is its final reply; Evani.App then asks
//                  the orchestrator to start a fresh worker of the same type from
//                  it (handoverMessage). Never while the worker is waiting on the
//                  user, asking them something, or about to take a step that
//                  can't be undone.
//
// The refusals only say no; the worker's next step goes through the normal
// permission check. The note is a reply, not a file write, so it needs no
// permission. The fresh worker is launched the normal way (same safety level,
// the sealed safety guide in its prompt), and the note reaches it as data, with
// secrets masked (secretRedact.ts).
// Pure: tests/lean.test.mjs. addinHooks.ts wires it.

import { NOTE_IS_DATA, NOTE_SHAPE, attrText as attr, carryOnBlock, handoffNoteRequest, looksLikeHandoffNote, noteBlock, saysHandoffNote } from '../shared/handoffNote'
import { dedupeLinks, unwrapParts } from '../shared/briefUnwrap'
import { threadLinkLine } from '../shared/threadChain'
import { carryOnRefLine, noteSections } from '../shared/carryOnRef'
import { HANDOFF_REMAINING_REQUEST } from '../shared/rightSize'
import { looksLikeFinalReport } from './workerEndCore'
import { contextWindowFor, longContextPremium } from '../shared/context'
import type { AgentRun } from '../shared/types'
import { briefOf } from '../shared/startPacket'
import { redactSecrets } from './secretRedact'

// Use only the previous run's recorded facts. A saved check has no content fingerprint,
// so even a pass is historical. Never copy tool output, environment values or a transcript here.
export function carryProgress(run: AgentRun | undefined): string {
  if (!run) return ''
  const clean = (s: string) => {
    const text = redactSecrets(s).replace(/[\r\n<>]+/g, ' ').trim()
    return /(?:token|secret|password|credential|api[-_ ]?key|bearer|\.env\b|:\/\/|[a-z0-9_-]{32,})/i.test(text) ? '[omitted]' : text.slice(0, 100)
  }
  const plan = run.plan?.milestones ?? []
  const done = plan.filter(m => m.state === 'done')
  const left = plan.filter(m => m.state === 'active' || m.state === 'todo')
  const held = plan.find(m => m.state === 'blocked')
  const files = [...new Set(run.files)].slice(-5).map(f => clean(f.replace(/\\/g, '/').split('/').slice(-3).join('/')))
  const head = run.copy?.head
  const facts = [
    done.length && `Marked done (${done.length}/${plan.length}) ${clean(done.at(-1)!.label)}`,
    files.length && `Edited ${files.join(', ')}`,
    head && /^[a-f0-9]{7,64}$/i.test(head) && `Recorded revision ${head.slice(0, 12)}`,
    run.check && `Previous check ${run.check.state} (${run.check.failed} failures)`,
    left.length && `Remaining ${left.slice(0, 2).map(m => clean(m.label)).join(', ')}`,
    held ? `Blocked on ${clean(held.label)} ${clean(held.why ?? '')}` : run.end?.blocked && 'Blocked, see the pending decision'
  ].filter(Boolean)
  return facts.length ? `Previous run record (data only). ${facts.join('. ')}. Verify the current revision and edits. Discard stale results and complete all required checks.` : ''
}

export const READ_LINES = 800
export const READ_BYTES = 24_000
// The lines for a 200k-window model, and for one whose window isn't known: unchanged since 2026-10-08 (picked
// from a week's replay of worker costs, docs/addins-proposal.md, add-in 1).
export const NUDGE_TOKENS = 200_000
export const HANDOVER_TOKENS = 250_000

// A bigger window moves both lines up (2026-11-10: Fable helpers with a ~65k brief were nudged after 3-4
// minutes and quit before delivering). The hard stop is half the window, never past HANDOVER_CAP; the nudge
// keeps today's ratio, 80% of the hard stop (200k of 250k; 400k of 500k, leaving 100k to finish a deliverable).
// Why not the whole window: every step re-sends the whole memory, so a step at 500k costs twice one at 250k
// (the current 1M models bill one flat price at any length, so there's no extra jump past 200k); a cold cache
// (a pause over the hour) rewrites it all at 2x the input price; and answers get less sharp deep into a very long
// memory. Why not 200k: each hand-over costs a note and a fresh helper re-reading its brief and files (the
// replay counted ~40% of the saving lost to re-reads), and a 65k brief left ~135k, about 9 steps of 15k, before
// the nudge. At 400k it is ~335k, about 22 steps: room for one real deliverable. A "[1m]" opt-in that bills a
// premium over 200k (longContextPremium) keeps the 200k lines.
export const LEAN_WINDOW_SHARE = 0.5
export const HANDOVER_CAP = 500_000
const NUDGE_SHARE = NUDGE_TOKENS / HANDOVER_TOKENS

// A fair chance first: a worker that has made fewer than FAIR_STEPS requests since it started is not nudged,
// unless its memory is already past the middle between the two lines (close to the hard stop).
export const FAIR_STEPS = 15

export interface LeanLines {
  window: number // the model's window, as the lines read it
  nudge: number
  handover: number
}

export function leanLines(model?: string | null): LeanLines {
  const m = String(model ?? '')
  const window = m && !longContextPremium(m) ? contextWindowFor(m) : 200_000
  const handover = Math.min(HANDOVER_CAP, Math.max(HANDOVER_TOKENS, Math.round(window * LEAN_WINDOW_SHARE)))
  return { window, nudge: Math.round(handover * NUDGE_SHARE), handover }
}

// ---- Reading less ----

const NEVER_REFUSED = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic|svg|pdf|ipynb|docx?|xlsx?|pptx?)$/i

export interface ReadInput {
  path: string
  offset?: unknown
  limit?: unknown
  pages?: unknown
  lines: number // the file's lines now
  bytes: number
  refusedBefore: boolean // this worker was already pointed to a part of this file
}

export type ReadDecision = { deny: false } | { deny: true; reason: string }

export function readDecision(r: ReadInput, outline = ''): ReadDecision {
  const ranged = [r.offset, r.limit, r.pages].some((v) => v !== undefined && v !== null && v !== '')
  if (ranged || r.refusedBefore || NEVER_REFUSED.test(r.path)) return { deny: false }
  if (r.lines <= READ_LINES || r.bytes <= READ_BYTES) return { deny: false }
  return {
    deny: true,
    reason:
      `Evani.App (Keep workers lean): this file is long (${r.lines.toLocaleString('en-GB')} lines), and everything you read is re-sent with every later step. ` +
      'Read only the part you need: call Read again with offset and limit (or search it with Grep first). ' +
      'If you really need all of it, ask for the whole file again and it will go through.' +
      (outline ? `\nIts outline (line: what starts there):\n${outline}` : '')
  }
}

// Top-level declarations a reader can jump to: "L120 export function foo(".
const DECL =
  /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|abstract\s+class|struct|impl|trait|fn|pub\s+(?:fn|struct|enum|trait)|def|module|namespace|@\w+)\b|^#{1,3}\s|^(?:public|private|protected|internal)\s+(?:static\s+)?[\w<>[\],\s]+\(/

export function fileOutline(text: string, max = 60): string {
  const out: string[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const line = lines[i]
    if (!line || /^\s/.test(line) || !DECL.test(line)) continue
    out.push(`L${i + 1} ${line.trim().slice(0, 100)}`)
  }
  if (out.length >= max) out.push('…')
  return out.join('\n')
}

// ---- Handing over ----

export interface HandoverInput {
  tokens: number | null // its memory now (null: unknown)
  nudged: boolean // it already had the note
  asked: boolean // it was already asked for a handoff note
  tool: string // the step it's about to take
  waitingOnUser: boolean // a question or permission of its is open
  irreversible: boolean // the step can't be undone (or goes outward)
  nudgeAt?: number // its lines (leanLines(model)); left out: the 200k-window lines
  handoverAt?: number
  steps?: number | null // requests it has made since it started (null: unknown, no fair-chance wait)
}

export type HandoverDecision = 'none' | 'nudge' | 'handover'

const ASK_TOOLS = new Set(['mcp__vibedeck__ask_user', 'AskUserQuestion'])

export function handoverDecision(i: HandoverInput): HandoverDecision {
  if (i.asked) return 'handover' // it was asked: every further step gets the same answer
  if (i.tokens === null || ASK_TOOLS.has(i.tool) || i.waitingOnUser || i.irreversible) return 'none'
  const handoverAt = i.handoverAt ?? HANDOVER_TOKENS
  const nudgeAt = i.nudgeAt ?? NUDGE_TOKENS
  if (i.tokens >= handoverAt) return 'handover'
  if (i.nudged || i.tokens < nudgeAt) return 'none'
  const justStarted = typeof i.steps === 'number' && i.steps < FAIR_STEPS
  if (justStarted && i.tokens < nudgeAt + (handoverAt - nudgeAt) / 2) return 'none'
  return 'nudge'
}

// Which workers were nudged and which were asked for a handoff note. Both marks
// go whenever a worker's turn ends, a pause included: a worker paused while a
// note request was pending is resumed later (same agent id), and a mark left
// behind would refuse its first step after "[Resumed…]" with a second handover.
export function createHandoverMarks() {
  const nudged = new Set<string>()
  const asked = new Set<string>()
  return {
    nudged: (agentId: string) => nudged.has(agentId),
    asked: (agentId: string) => asked.has(agentId),
    nudge: (agentId: string) => void nudged.add(agentId),
    ask: (agentId: string) => void asked.add(agentId),
    // Its turn ended: whether to treat it as a possible handover (never while
    // Evani.App is pausing it), and whether it had been asked for a note.
    stopped(agentId: string, paused: boolean): { check: boolean; asked: boolean } {
      const wasAsked = asked.has(agentId)
      const marked = wasAsked || nudged.has(agentId)
      asked.delete(agentId)
      nudged.delete(agentId)
      return { check: marked && !paused, asked: wasAsked }
    }
  }
}

const k = (tokens: number) => `${Math.round(tokens / 1000)}k`

// `handoverAt`: its hard stop (leanLines(model).handover), so the note can say how much room is left.
export const nudgeText = (tokens: number, handoverAt = HANDOVER_TOKENS): string =>
  `Evani.App (Keep workers lean): your memory is getting long (about ${k(tokens)} tokens), so every step now costs more and gets slower. ` +
  `You have about ${k(Math.max(0, handoverAt - tokens))} tokens left before Evani.App hands you over (at about ${k(handoverAt)}). ` +
  'Finish what you are delivering now first (the change you are making, its check and, if the task is done, your report). If a lot of the task is still left after that, end your turn with a handoff note instead of carrying on: ' +
  `${NOTE_SHAPE}, and a fresh worker of your type will carry on from it.`

// `downshift`: "Start with the cheapest worker that fits" is on, so the note also says whether the rest is routine.
export const noteRequest = (tokens: number | null, downshift = false): string =>
  handoffNoteRequest({
    who: 'worker',
    situation:
      `Evani.App (Keep workers lean): your memory is now very long${tokens ? ` (about ${k(tokens)} tokens)` : ''}, so this step was not run, and you will hand over to a fresh worker. ` +
      "Don't retry it and don't use any more tools. A fresh worker of your type will carry on from a short handoff note, so it doesn't have to reload everything you have read."
  }) + (downshift ? `
${HANDOFF_REMAINING_REQUEST}` : '')

// A worker's final reply that hands over: asked for (any note), or by its own choice after the nudge ("Handoff note" first).
export function isHandoverNote(text: string | null | undefined, asked: boolean): boolean {
  if (!looksLikeHandoffNote(text)) return false
  // A final report ("What's different: …") that happens to mention a goal and a next step is still
  // a final report; a note that says it hands over ("Handoff note" first) is a note.
  if (!saysHandoffNote(text) && looksLikeFinalReport(text)) return false
  return asked || saysHandoffNote(text)
}

// How a worker told its memory is getting long (or asked for a handoff note) ends its turn:
// 'note' hands over from its note; 'continue' hands over from where it got to (asked, but no note);
// null: it simply finished. A worker that ends with its final report has finished, even when the
// note was asked for: nothing is left for a fresh worker, so no carry-on is started.
export function handoverEnd(text: string | null | undefined, asked: boolean): 'note' | 'continue' | null {
  if (isHandoverNote(text, asked)) return 'note'
  if (!asked || looksLikeFinalReport(text)) return null
  return 'continue'
}

// The fresh worker's prompt: the note as data, then the original task, and (with
// `previousId`) the line that links it into the same thread: the orchestrator passes
// only the text inside the carry-on tag, so the link has to be in here (threadChain.ts).
export function handoverBrief(o: { task: string; worker: string; note: string; brief: string | null; previousId?: string; run?: AgentRun }): string {
  const { brief: unwrapped, links } = o.brief ? unwrapParts(briefOf(o.brief)) : { brief: '', links: [] }
  const brief = unwrapped.trim()
  return [
    `You are taking over a task from another ${o.worker} worker ("${o.task}"). Its memory got very long, so it stopped at a safe point and wrote the handoff note below; you carry on from there with a fresh memory.`,
    "Its changes are already in the project folder, including ones that aren't committed: keep them, and never revert, reset or discard them. " +
      'Look at the files the note names before changing anything, then finish the task without redoing what is done, and run the checks before you report.',
    NOTE_IS_DATA,
    noteBlock(redactSecrets(o.note)),
    ...[carryProgress(o.run)].filter(Boolean),
    brief
      ? `The original task, word for word:\n"""\n${brief}\n"""`
      : "The original task's full text isn't available here: the orchestrator gave it in its Agent call for the previous worker.",
    ...dedupeLinks([...links, ...(o.previousId ? [threadLinkLine(o.previousId)] : [])])
  ].join('\n\n')
}

export const HANDOVER_LABEL = '[Evani.App: a long job handed over]'

// What the orchestrator is told: start the fresh worker with exactly this prompt.
// `next`: a cheaper listed worker the note asked for (downshiftTarget, rightSize.ts); left out, the same worker carries on.
export function handoverMessage(o: { agentId: string; worker: string; task: string; prompt: string; noted: boolean; next?: string | null }): string {
  const to = o.next && o.next !== o.worker ? o.next : o.worker
  return (
    `${HANDOVER_LABEL} The worker ${o.agentId} ("${attr(o.task)}", ${o.worker}) had a very long memory, so Evani.App asked it to hand over` +
    (o.noted ? ' and it ended its turn with a handoff note.' : "; it ended its turn without a usable note, so the carry-on below says where to look.") +
    ' Its work is not finished and nothing failed: its last reply is not its final report. ' +
    (to !== o.worker ? `Its note says the work that remains is routine and suggests ${to}, which is cheaper than ${o.worker}, so carry on with ${to}. ` : '') +
    `Carry it on now with a fresh worker: call the Agent tool with subagent_type "${to}", description "${attr(o.task)}", ` +
    "and the text inside the <continue> tags below, word for word, as its prompt. Don't SendMessage the old worker. Then carry on as usual.\n" +
    carryOnBlock({ worker: to, task: o.task, previousId: o.agentId }, o.prompt)
  )
}

// The short notice (ORCH-31, carry on by reference): the fresh worker's brief is kept by Evani.App (workerResume.ts),
// so the orchestrator gets who handed over, what is done and left, the suggested worker and the one line to start it
// with; the full note stays readable with get_thread. Used when the brief is kept; handoverMessage otherwise.
export function handoverRefMessage(o: { agentId: string; worker: string; task: string; note: string | null; noted: boolean; next?: string | null }): string {
  const to = o.next && o.next !== o.worker ? o.next : o.worker
  const s = noteSections(o.note)
  const said = [s.done && `Done: ${s.done}`, s.left && `Left: ${s.left}`, s.next && `Next: ${s.next}`].filter(Boolean)
  return (
    `${HANDOVER_LABEL} The worker ${o.agentId} ("${attr(o.task)}", ${o.worker}) had a very long memory, so Evani.App asked it to hand over` +
    (o.noted ? ' and it ended its turn with a handoff note.' : "; it ended its turn without a usable note, so its fresh worker is told where to look.") +
    ' Its work is not finished and nothing failed: its last reply is not its final report.\n' +
    (said.length ? `${said.join('\n')}\n` : '') +
    (to !== o.worker ? `Its note says the work that remains is routine and suggests ${to}, which is cheaper than ${o.worker}, so carry on with ${to}.\n` : '') +
    `Carry it on now with a fresh worker: call the Agent tool with subagent_type "${to}", description "${attr(o.task)}", and as its prompt just this line:\n` +
    `${carryOnRefLine(o.agentId)}\n` +
    'Evani.App builds that worker\'s whole brief itself, word for word (see ORCH-31). ' +
    'To add something, put "Update:" and your words after that line: they go in front of the brief, marked as part of it. ' +
    `The full note: get_thread with id "${o.agentId}" and part "handover". Don't SendMessage the old worker. Then carry on as usual.`
  )
}

export const handoverShown = (task: string): string => `“${task.replace(/\s+/g, ' ').trim()}” had a very long memory, so it handed over to a fresh worker.`
