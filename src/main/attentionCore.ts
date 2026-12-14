// Anything waiting on the user, as "needs you" items (see src/shared/askUser.ts):
// the rules for spotting them and the words for each, plain logic with no
// imports beyond types (and pure shared helpers: visualReview.ts, readyWords.ts),
// so it runs in Node tests (tests/attention.test.mjs).
// attention.ts wires it to the chats, Threads, the folder lock and schedules.
//
//   permission  Claude Code waits for "Allow?" on a tool
//   blocked     the folder lock stopped a write outside the project
//   report      a finished thread's report asks a question or needs a decision
//   question    the orchestrator's turn ended by asking the user something
//   schedule    a scheduled run was missed; run it now or skip it
//   ready       a thread finished with changes to check (not blocking: a heads-up)

import type { AgentRun, ImageAttachment, ThreadReview } from '../shared/types'
import { picturesLabel } from '../shared/imageAttach'
import type { SafetyStep } from '../shared/safety'
import { permissionIndex, suggestDesktop, type PermissionSuggestion } from '../shared/cardSuggest'
import { DESKTOP_CHOICE_LABEL, desktopCardChoices, requestWords, type DesktopApprovalRequest } from '../shared/desktopControl'
import { PUBLISH_OPTIONS, publishQuestion, type PublishCard } from '../shared/publishGuard'
import { REAL_INPUT_OPTIONS, REAL_INPUT_RECOMMENDED, REAL_INPUT_RECOMMENDED_WHY, realInputCardOf, type RealInputKind } from '../shared/realInput'
import type { AskRequest } from '../shared/askUser'
import { restartTitle, restartWords, whatsNewLine } from '../shared/restartAsk'
import type { RaiseInput } from './askUserCore'
import { isUserPage, type VisualCard } from '../shared/visualReview'
import { isReadyLine, readyWordsFor } from '../shared/readyWords'
import { whereOfFiles } from '../shared/readyState'
import type { ReadyDoneCheck } from '../shared/doneCheck'
import { findWaitingOnYou } from './waitingOnYouCore'
import { changeOf, changeProblems, reportSide, type CardChange } from '../shared/cardChange'
import { isPlainText } from '../shared/plainWords'
import { checkDecisionCard, isVisibleText, plainStep, SITUATION_MISSING, unclearAnswerNote, unclearDecisionCard, type CardCheck, type DecisionCard, type DecisionCardInput } from '../shared/cardContract'

const MAX_CONTEXT = 1500

const oneLine = (text: string) => text.replace(/`+/g, '').replace(/\s+/g, ' ').trim()
const clip = (text: string, max: number) => {
  const t = oneLine(text)
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}

// ---- Does a thread's report ask you something? (Threads "Waiting on you") ----
// Cheap and cautious: a line that ends in a question mark, or plain decision
// wording. A miss only means it shows as Ready for review instead.

const DECISION =
  /\b(needs? (a |your |the user's )?(decision|input|approval|confirmation|go-ahead)|decisions? (is |are )?(needed|required)|decisions? (for|from) (you|the user)|for (you|the user) to (decide|choose|confirm)|your call\b|please (confirm|decide|choose|advise)\b|let me know (if|whether|which|how)\b|awaiting (your|a) (decision|input|confirmation|go-ahead|answer)|before I (proceed|continue|go ahead)|up to (you|the user) (to decide|whether|which))/i

// A line of a report or reply as plain text: no list marker, heading marks,
// emphasis or inline code. Empty for lines that don't count (quotes, tables).
// keepCode: keep inline code's words (without the backticks) instead of "`…`".
function plainLine(raw: string, keepCode = false): string {
  const line = raw
    .trim()
    .replace(/^([-*+]|\d+[.)])\s+/, '')
    .replace(/^#+\s*/, '')
    .trim()
  if (!line || line.startsWith('>') || line.startsWith('|')) return ''
  return line.replace(/`([^`]*)`/g, keepCode ? '$1' : '`…`').replace(/[*_]+/g, '').trim()
}

// The line that asks, and where it is (its line number).
export function findQuestionAt(report: string | undefined): { line: string; at: number } | undefined {
  if (!report) return undefined
  let fenced = false
  const lines = report.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const plain = plainLine(lines[i])
    if (!plain) continue
    // The report's plain lines for the card ("What to check: … Does it look right?") are for
    // the ready card, not a question that stops the thread (src/shared/readyWords.ts).
    if (isReadyLine(plain)) continue
    if (/^open questions?:?$/i.test(plain)) return { line: plain, at: i }
    // "Questions for you:" as a heading asks; a sentence that only mentions one ("… is read as a question for
    // you") does not (the 2026-11-10 false card for a finished reviewer, ASK-17).
    if (/^questions? for (?:you|the user|the orchestrator)\b/i.test(plain)) return { line: plain, at: i }
    if (plain.length >= 12 && /\?\)?$/.test(plain) && !/^["“']/.test(plain)) return { line: plain, at: i }
    if (DECISION.test(plain)) return { line: plain, at: i }
  }
  return undefined
}

export const findQuestion = (report: string | undefined): string | undefined => findQuestionAt(report)?.line

// The report from the asking line on (the decisions usually follow a heading).
export function reportExcerpt(report: string, at: number): string {
  const text = report.split(/\r?\n/).slice(at).join('\n').trim()
  return text.length > MAX_CONTEXT ? `${text.slice(0, MAX_CONTEXT)}…` : text
}

// ---- Does the orchestrator's reply end by asking you something? ----
// The matching lives in waitingOnYouCore.ts (plain rules, no model calls).
export { findOrchestratorQuestion } from './waitingOnYouCore'

// The end of a reply, for the plain-words rewrite.
export function replyTail(text: string): string {
  const t = text.trim()
  return t.length > MAX_CONTEXT ? `…${t.slice(-MAX_CONTEXT)}` : t
}

// ---- The items ----

export const ALLOW = 'Allow'
export const DONT_ALLOW = "Don't allow"
export const ALLOW_FOLDER = 'Allow folder'
export const RUN_NOW = 'Run it now'
export const SKIP = 'Skip it'

// `options`: a key card's own words (src/shared/keyFolderKeys.ts): "Use it freely in this project" / "Just this once" / "Don't use it"; the first allows.
// `suggest`: the card's suggested choice (src/shared/cardSuggest.ts), marked Recommended with its reason.
export function permissionItem(p: { projectId: string; itemId: string; agentId: string; label: string; detail: string; step?: SafetyStep; options?: string[]; suggest?: PermissionSuggestion; desk?: RaiseInput['desk']; ownerOnly?: true; ownerClick?: true; spendStep?: true; pushStep?: true; ownerStep?: RaiseInput['ownerStep']; keyKind?: RaiseInput['keyKind']; keyNames?: string[]; ceoTool?: string }): RaiseInput {
  const options = p.options ? [...p.options] : [ALLOW, DONT_ALLOW]
  const recommended = p.suggest ? permissionIndex(p.suggest, options.length) : undefined
  return {
    ...(p.suggest && recommended !== undefined ? { recommended, recommendedWhy: p.suggest.why } : {}),
    source: 'permission',
    ...(p.step ? { step: p.step } : {}),
    ...(p.desk ? { desk: p.desk } : {}),
    ...(p.ownerOnly ? { ownerOnly: true as const } : {}),
    // CEO mode's gate (src/shared/ceoMode.ts ceoPlan): what only the owner may allow.
    ...(p.ownerClick ? { ownerClick: true as const } : {}),
    ...(p.spendStep ? { spendStep: true as const } : {}),
    ...(p.pushStep ? { pushStep: true as const } : {}),
    ...(p.ownerStep ? { ownerStep: p.ownerStep } : {}),
    ...(p.keyKind ? { keyKind: p.keyKind } : {}),
    ...(p.keyNames?.length ? { keyNames: [...p.keyNames] } : {}),
    ...(p.ceoTool ? { ceoTool: p.ceoTool } : {}),
    key: `permission:${p.projectId}:${p.itemId}`,
    projectId: p.projectId,
    agentId: p.agentId,
    original: {
      // A plain question about what will happen, with what it means below (src/shared/plainPermission.ts):
      // never a tool name or the raw command.
      question: clip(p.label, 300) || 'Go ahead with this step?',
      reason: clip(p.detail, 500) || 'It needs your OK before it carries on.',
      impact: 'It stays paused until you allow or refuse it.',
      options,
      // ASK-23: the orchestrator's own step is about the step itself (its thread is only "Orchestrator").
      ...(p.agentId === 'orchestrator' ? { subject: stepSubject(p.label) } : {})
    },
    choicesOnly: true
  }
}

// The step a permission card is about, as its subject: "Go ahead and make the city world 100 × 100 m?" → "Make the
// city world 100 × 100 m" (ASK-23).
export function stepSubject(label: string): string {
  const t = clip(label, 120)
    .replace(/^(?:go ahead and|go ahead with|allow it to|allow your orchestrator to|let it|ok to|okay to)\s+/i, '')
    .replace(/[?.!]+$/, '')
    .trim()
  return t ? `Your orchestrator’s step: ${t.charAt(0).toLowerCase()}${t.slice(1)}` : 'Your orchestrator’s next step'
}

// Which "needs you" items also get a card in the project's chat: waiting ones, ones decided while
// you were away and not looked at yet ("I'm away"), and a heads-up for a few hours. Not:
//   - a permission question: its Allow card is already in the chat (chat.ts canUseTool), and
//     two cards for one step asked you twice. Its item is the tag, notification and Threads entry,
//     and either one answers both (attention.ts, chat.ts answerPermission). Decided while you
//     were away, it does show, so you see what was decided for you.
//   - a Prior art pick or a confirmed brief: their own cards are already in the chat. Decided while
//     you were away, it does show, so the thread says it was "I'm away", not you, who picked.
export function askShowsInChat(r: AskRequest, now: number, fyiShownMs: number): boolean {
  const source = r.source ?? 'ask'
  if ((source === 'research' || source === 'brief') && !(r.auto && !r.auto.seen)) return false
  if (source === 'permission' && r.state === 'pending') return false
  return r.state === 'pending' || (!!r.auto && !r.auto.seen) || (!!r.fyi && r.state === 'resolved' && now - r.createdAt < fyiShownMs)
}

// An agent called Claude Code's Artifact tool: Publish / Don't publish (only your click allows it).
export function publishItem(p: { key: string; projectId: string; agentId: string; card: PublishCard }): RaiseInput {
  return {
    source: 'publish',
    key: p.key,
    projectId: p.projectId,
    agentId: p.agentId,
    publish: p.card,
    original: {
      question: clip(publishQuestion(p.card), 300),
      reason: clip(p.card.note ?? 'It sends something to claude.ai.', 500),
      impact: 'Nothing is published unless you click Publish. It stays paused until you choose.',
      options: [...PUBLISH_OPTIONS],
      ...(clip(p.card.title ?? '', 90) ? { subject: `“${clip(p.card.title, 90)}” on claude.ai` } : {})
    },
    choicesOnly: true
  }
}

// The real mouse and keyboard (realInputGateCore.ts): Allow for this test / Not now (recommended).
export function realInputItem(p: { key: string; projectId: string; projectName: string; agentId: string; kind: RealInputKind }): RaiseInput {
  const card = realInputCardOf(p)
  return {
    source: 'realinput',
    key: p.key,
    projectId: p.projectId,
    agentId: p.agentId,
    original: { question: clip(card.question, 300), reason: clip(card.reason, 500), impact: card.impact, options: [...REAL_INPUT_OPTIONS] },
    choicesOnly: true,
    recommended: REAL_INPUT_RECOMMENDED,
    recommendedWhy: REAL_INPUT_RECOMMENDED_WHY
  }
}

// Desktop control wants to use an app (desktopControl.ts askCard): the bar's own card again, as a "needs you" card in
// the asking job's chat and on the paired phone: This time / Always / Don't allow, with the bar's recommendation
// (cardSuggest.ts suggestDesktop: This time when the owner's own message asked for it). Only the owner's answer counts.
export function desktopItem(r: DesktopApprovalRequest): RaiseInput {
  const w = requestWords(r)
  const choices = desktopCardChoices(r)
  const rec = suggestDesktop(r)
  const recommended = choices.indexOf(rec.choice)
  return {
    source: 'desktop',
    key: `desktop:${r.id}`,
    projectId: r.projectId,
    agentId: r.agentId || 'orchestrator',
    original: {
      question: clip(w.title, 300),
      reason: clip(w.body, 500),
      impact: 'Nothing is clicked, typed or read in that app unless you allow it. The agent waits until you choose.',
      options: choices.map((c) => DESKTOP_CHOICE_LABEL[c]),
      subject: clip(r.app, 90)
    },
    choicesOnly: true,
    ...(recommended >= 0 ? { recommended, recommendedWhy: rec.why } : {})
  }
}

// The orchestrator asked to Restart & update (or Pause all and close): a plain card, Restart now / Later.
// It confirms or declines the real pending request (restartConfirmCore.ts); the confirm window does the same.
export function restartItem(p: { key: string; projectId: string; quit?: boolean; live?: boolean; disruptive?: boolean; reason?: string }): RaiseInput {
  const words = restartWords(p)
  const whatsNew = whatsNewLine(p.reason)
  return {
    source: 'restart',
    key: p.key,
    projectId: p.projectId,
    agentId: 'orchestrator',
    thread: restartTitle(p),
    original: { question: words.question, reason: words.reason, impact: words.impact, options: [...words.options] },
    choicesOnly: true,
    // Restart & update: Restart now (a disruptive one: Restart when jobs finish); a window update: Update now (Pause all and close recommends nothing).
    ...(words.recommended !== undefined ? { recommended: words.recommended, ...(words.recommendedWhy ? { recommendedWhy: words.recommendedWhy } : {}) } : {}),
    restart: { ...(p.quit ? { quit: true } : {}), ...(p.live ? { live: true } : {}), ...(p.disruptive && !p.quit && !p.live ? { disruptive: true } : {}), ...(whatsNew ? { whatsNew } : {}) }
  }
}

const folderOf = (file: string) => file.replace(/[\\/][^\\/]*$/, '') || file

// One item per blocked file, however often it is tried.
export const blockedKey = (projectId: string, file: string) => `blocked:${projectId}:${file}`

// The folder by its own name when that is plain ("Documents"); the full path is under Details.
const folderName = (path: string): string => {
  const name = folderOf(path).split(/[\\/]/).filter(Boolean).pop() ?? ''
  return name && !/^[A-Za-z]:$/.test(name) && isVisibleText(name) && isPlainText(name) ? name : ''
}

export function blockedItem(b: { projectId: string; agentId: string; path: string }): RaiseInput {
  const name = folderName(b.path)
  return {
    source: 'blocked',
    key: blockedKey(b.projectId, b.path),
    projectId: b.projectId,
    agentId: b.agentId,
    original: {
      question: name ? `Allow it to save files in the "${name}" folder, outside this project?` : 'Allow it to save files in a folder outside this project?',
      reason: "It tried to save a file outside this project's folder, so Evani.App's folder lock stopped it. The exact folder is under Details.",
      impact: "It can't save there unless you allow that folder.",
      options: [ALLOW_FOLDER, DONT_ALLOW],
      context: `Folder: ${folderOf(b.path)}\nFile it tried to save: ${b.path}`
    },
    choicesOnly: true
  }
}

// ---- A decision spelled out in a report (src/shared/plainCard.ts DECISION_BLOCK_RULE) ----
//   Decision: <one plain question>?      Situation: <which job, what was happening (ASK-20)>   Why: <why it is needed>
//   Option N: <label> | <what happens>   (also "label — effect" or "label – effect")
//   Recommended: <N or label> | <reason> Details: <technical detail, optional>
//   No decision needed: <what it will do>  (instead of a block, after being asked to restate)
//   Changes: / Before: / After:           an update or deploy approval's what-changes line and its before and after
//                                         ("Before: <plain line> | <optional picture or page>"), ASK-22
// Lines in fenced code don't count; list marks and ** / __ are stripped, backticks are kept
// (so code in a line still fails the plain-words check). Plain rules, no model.

export type ReportDecision =
  | { kind: 'none' }
  | { kind: 'notNeeded'; note: string }
  | { kind: 'block'; input: DecisionCardInput; check: CardCheck; at: number; change?: CardChange }

const BLOCK_KEY = /^(decision|situation|why|option\s*(\d+)|recommended|details|changes|before|after|no decision needed)\s*:\s*(.*)$/i
const EFFECT_SPLIT = /\s*\|\s*|\s+[—–]\s+/

function blockLine(raw: string): string {
  return raw
    .trim()
    .replace(/^([-*+]|\d+[.)])\s+/, '')
    .replace(/^#+\s*/, '')
    .replace(/\*\*|__/g, '')
    .trim()
}

const splitOnce = (text: string): [string, string] => {
  const m = EFFECT_SPLIT.exec(text)
  return m ? [text.slice(0, m.index).trim(), text.slice(m.index + m[0].length).trim()] : [text.trim(), '']
}

export const MORE_THAN_ONE_DECISION =
  'The report asks more than one decision: put only the most urgent one in the block, and ask the next one after it is answered.'

export function decisionFromReport(report: string | undefined): ReportDecision {
  if (!report?.trim()) return { kind: 'none' }
  const lines = report.split(/\r?\n/)
  let fenced = false
  let started = false
  let more = false
  let at = -1
  let question = ''
  let why = ''
  let situation = ''
  let recommended = ''
  let recommendedWhy = ''
  let notNeeded = ''
  let changes = ''
  let before: string | null = null
  let after: string | null = null
  const details: string[] = []
  const options: { label: string; effect: string }[] = []
  let last: 'why' | 'situation' | 'option' | 'recommended' | 'details' | null = null
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      fenced = !fenced
      if (last === 'details') details.push(lines[i].trim())
      continue
    }
    if (fenced) {
      if (last === 'details') details.push(lines[i])
      continue
    }
    const line = blockLine(lines[i])
    if (!line) {
      if (last === 'details') details.push('')
      else last = null
      continue
    }
    const m = BLOCK_KEY.exec(line)
    if (!m) {
      // A line that carries on the one above it (no blank line between).
      if (last === 'details') details.push(lines[i].trim())
      else if (last === 'why') why += ` ${line}`
      else if (last === 'situation') situation += ` ${line}`
      else if (last === 'option' && options.length) options[options.length - 1].effect = `${options[options.length - 1].effect} ${line}`.trim()
      else if (last === 'recommended') recommendedWhy += ` ${line}`
      continue
    }
    const key = m[1].toLowerCase().replace(/\s+/g, ' ')
    const rest = m[3].trim()
    if (key === 'no decision needed') {
      if (!started) notNeeded = rest || 'No decision is needed.'
      last = null
      continue
    }
    if (key === 'decision') {
      if (question) {
        more = true
        break
      }
      question = rest
      started = true
      if (at < 0) at = i
      last = null
      continue
    }
    if (key.startsWith('option')) {
      const [label, effect] = splitOnce(rest)
      options.push({ label, effect })
      if (!started) at = i
      started = true
      last = 'option'
      continue
    }
    if (!started) continue // "Why:" or "Details:" in an ordinary report
    if (key === 'why') {
      why = rest
      last = 'why'
    } else if (key === 'situation') {
      situation = rest
      last = 'situation'
    } else if (key === 'recommended') {
      ;[recommended, recommendedWhy] = splitOnce(rest)
      last = 'recommended'
    } else if (key === 'details') {
      details.push(rest)
      last = 'details'
    } else if (key === 'changes') {
      changes = rest
      last = null
    } else if (key === 'before') {
      before = rest
      last = null
    } else if (key === 'after') {
      after = rest
      last = null
    }
  }
  if (!started) return notNeeded ? { kind: 'notNeeded', note: notNeeded } : { kind: 'none' }
  // "2", "Option 2" or the option's own label.
  const pick = recommended.replace(/[."']+$/g, '').trim()
  const byNumber = /^(?:option\s*)?(\d+)$/i.exec(pick)
  const index = byNumber
    ? Number(byNumber[1]) - 1
    : pick
      ? options.findIndex((o) => o.label.toLowerCase() === pick.toLowerCase())
      : -1
  const input: DecisionCardInput = {
    question,
    reason: why,
    options,
    ...(recommended ? { recommended: index } : {}),
    recommendedWhy,
    details: details.join('\n').trim(),
    ...(situation.trim() ? { situation: situation.trim() } : {})
  }
  // ASK-20: a helper's decision says which job asks and what was happening, or it goes back to be restated.
  const checked = checkDecisionCard(input)
  const missing = situation.trim() ? [] : [SITUATION_MISSING]
  // ASK-22: an update or deploy approval says what changes and gives its before and after, or it is sent back.
  const changeArgs = {
    question,
    reason: why,
    options: options.map((o) => o.label),
    option_descriptions: options.map((o) => o.effect),
    ...(changes ? { changes } : {}),
    ...(before !== null ? { before: reportSide(before) } : {}),
    ...(after !== null ? { after: reportSide(after) } : {}),
    details: input.details
  }
  const changeIssues = changeProblems(changeArgs, { report: true })
  const change = changeIssues.length ? null : changeOf(changeArgs)
  const issues = [...missing, ...changeIssues]
  const check: CardCheck = issues.length ? { ok: false, problems: [...(checked.ok ? [] : checked.problems), ...issues] } : checked
  const withChange = change ? { change } : {}
  if (more) return { kind: 'block', input, check: { ok: false, problems: [...(check.ok ? [] : check.problems), MORE_THAN_ONE_DECISION] }, at, ...withChange }
  return { kind: 'block', input, check, at, ...withChange }
}

export const reportKey = (t: { projectId: string; agentId: string; endedAt: number }) => `report:${t.projectId}:${t.agentId}:${t.endedAt}`
export const REPORT_IMPACT = 'Your answer is sent to the thread.'

type ReportInput = { projectId: string; agentId: string; title: string; endedAt: number; report: string }

// The report's words for Details: its own technical detail first, then the report itself.
function reportContext(report: string, details?: string): string {
  const text = [details?.trim(), report.trim() ? `Its report:\n${report.trim()}` : ''].filter(Boolean).join('\n\n')
  return text.length > MAX_CONTEXT ? `${text.slice(0, MAX_CONTEXT)}…` : text
}

// A decision card from a block that passed the card contract: the question, why, each option with
// what it does, and the recommended one with its reason. Not choices-only, so Open thread, Dismiss,
// Send answer and Comment all stay.
export function decisionReportItem(t: ReportInput, card: DecisionCard): RaiseInput {
  // ASK-22: its what-changes line and before and after, read from the same report (the block that passed).
  const found = decisionFromReport(t.report)
  const change = found.kind === 'block' ? found.change : undefined
  return {
    source: 'report',
    key: reportKey(t),
    projectId: t.projectId,
    agentId: t.agentId,
    thread: t.title,
    original: {
      question: card.question,
      reason: card.reason,
      impact: REPORT_IMPACT,
      options: card.options.map((o) => o.label),
      optionDescriptions: card.options.map((o) => o.effect),
      ...(card.situation ? { situation: card.situation } : {}),
      context: reportContext(t.report, card.details),
      ...(card.details ? { details: card.details } : {})
    },
    recommended: card.recommended,
    recommendedWhy: card.recommendedWhy,
    cardRules: 1,
    ...(change ? { change } : {})
  }
}

// A finished thread's report as a card, only when it spells out its decision in a block that
// passes (decisionFromReport). Anything else is sent back to restate first (cardRestateCore.ts).
export function reportItem(t: ReportInput): RaiseInput | null {
  const d = decisionFromReport(t.report)
  return d.kind === 'block' && d.check.ok ? decisionReportItem(t, d.check.card) : null
}

// The helper still couldn't make its decision clear (after its tries): the fixed plain card
// (Ask it to explain / Skip “<step>” / Stop the task), its own words under Details. The step is
// its report's own Decision line when that is a short "Should I …?", else its plan's blocked or
// active milestone (`plan`), else a generic "Skip the unclear step".
// `viaOrchestrator`: ASK-17's last resort (the orchestrator had it first and didn't take it in time).
export function unclearReportItem(t: ReportInput, p: { tried?: boolean; plan?: readonly { label?: string; state?: string }[]; viaOrchestrator?: boolean } = {}): RaiseInput {
  const decisionLine = /^\s*(?:[-*]\s*)?\**decision\**\s*:\s*(.+)$/im.exec(t.report ?? '')?.[1]
  const step = plainStep({ question: decisionLine, plan: p.plan })
  const card = unclearDecisionCard({ who: 'helper', tried: p.tried, step, ...(p.viaOrchestrator ? { viaOrchestrator: true } : {}) })
  return {
    source: 'report',
    key: reportKey(t),
    projectId: t.projectId,
    agentId: t.agentId,
    thread: t.title,
    original: {
      question: card.question,
      reason: card.reason,
      impact: REPORT_IMPACT,
      options: card.options.map((o) => o.label),
      optionDescriptions: card.options.map((o) => o.effect),
      context: reportContext(t.report)
    },
    recommended: card.recommended,
    recommendedWhy: card.recommendedWhy,
    cardRules: 1
  }
}

// The orchestrator's reply ends by asking you something, or says it waits for your OK,
// and nothing real is waiting already (waitingOnYouCore.needsFallback): a card in its
// own words, with quick answers when the choices are clear. Never reworded by a model.
export const QUESTION_REASON = 'Your orchestrator is waiting for you.'
export const QUESTION_IMPACT = "It won't carry on with this until you answer."

export function questionItem(q: { projectId: string; turnId: string; text: string }): RaiseInput | null {
  const found = findWaitingOnYou(q.text)
  if (!found) return null
  const options = found.options?.map(oneLine)
  const at = q.text.lastIndexOf(found.question)
  const context = at >= 0 ? q.text.slice(0, at).trim().split(/\r?\n/).slice(-3).map((line) => plainLine(line, true))
    .filter((line) => line.length >= 12 && isPlainText(line) && !/(?:…|\.{3})$/.test(line)).join(' ') : ''
  return {
    source: 'question',
    key: `question:${q.projectId}:${q.turnId}`,
    projectId: q.projectId,
    agentId: 'orchestrator',
    original: {
      question: oneLine(found.question),
      reason: context || 'The message gives this question without further plain context. You can ask why the choice is needed.',
      impact: QUESTION_IMPACT,
      ...(options?.length ? { options } : {}),
      context: replyTail(q.text)
    },
    ...(options?.length && found.recommended !== undefined ? { recommended: found.recommended, ...(found.recommendedWhy ? { recommendedWhy: found.recommendedWhy } : {}) } : {})
  }
}

export function scheduleItem(s: { projectId: string; runId: string; name: string; reason?: string }): RaiseInput {
  return {
    source: 'schedule',
    key: `schedule:${s.runId}`,
    projectId: s.projectId,
    agentId: 'schedule',
    thread: `Schedule "${clip(s.name, 60)}"`,
    original: {
      question: `Run the scheduled task "${clip(s.name, 80)}" now, or skip it?`,
      reason: s.reason || "It was due while Evani.App wasn't running.",
      impact: "It won't run until you choose.",
      options: [RUN_NOW, SKIP]
    },
    choicesOnly: true
  }
}

// ---- An App Studio review waits for your OK (studio_review) ----
// Not only inside App Studio: a card in the project's chat (Approve / Request changes,
// Open in App Studio), its "needs you" tag and a notification. One per studio_review
// call, so asking again (an updated review) brings a fresh card to the bottom.

export const STUDIO_APPROVE = 'Approve'
export const STUDIO_CHANGES = 'Request changes'
export const studioKeyPrefix = (projectId: string, reviewId: string) => `studio:${projectId}:${reviewId}:`

export function studioItem(s: { projectId: string; reviewId: string; call: string; appId: string; appName: string; note?: string }): RaiseInput {
  const name = clip(s.appName, 60) || 'the app'
  const note = s.note ? clip(s.note.replace(/\s+/g, ' ').trim(), 200) : ''
  return {
    source: 'studio',
    key: `${studioKeyPrefix(s.projectId, s.reviewId)}${s.call}`,
    projectId: s.projectId,
    agentId: 'orchestrator',
    studioApp: { id: s.appId, name: s.appName },
    original: {
      question: `Do you approve the changes to ${name}?`,
      reason: `Your orchestrator is waiting for your OK. Open App Studio to see the old and new versions side by side.${note ? ` ${note}` : ''}`,
      impact: "It won't treat the changes as approved until you answer.",
      options: [STUDIO_APPROVE, STUDIO_CHANGES],
      subject: `${name} in App Studio`
    }
  }
}

const SAYS_APPROVE = /^(yes|yep|ok|okay|approve[ds]?|looks? (good|great|fine)|lgtm|go ahead|fine|all good)\b/i

// What your answer on that card means for the review: approve it, or changes (in your words).
export function studioDecisionOf(r: Pick<AskRequest, 'answer' | 'original'>): { status: 'approved' } | { status: 'changes'; comment: string } | null {
  const answer = (r.answer ?? '').trim()
  if (!answer) return null
  if (answer === STUDIO_APPROVE || SAYS_APPROVE.test(answer)) return { status: 'approved' }
  if (answer === STUDIO_CHANGES)
    return { status: 'changes', comment: 'The user asked for changes from the chat card but did not say what yet. Ask them what to change.' }
  return { status: 'changes', comment: answer }
}

// Told to the orchestrator after an approval from the chat card: an OK, never a go-ahead to publish.
export const studioApprovedText = (appName: string) =>
  `[From the user, on the App Studio card] Approved the changes to ${appName}. This approves the changes only, not publishing or building them: ask before you publish.`

// ---- A Prior art card waits for your pick (research.ts) ----
// Its card is the Prior art card in the chat; this item gives it the "needs you" tag
// and a notification (and lets EVANI AI pass on your pick).

export const BUILD_FRESH = 'Build fresh'
export const researchKey = (cardId: string) => `research:${cardId}`

// `top`: the report is ranked, so its first finding is the top pick (src/shared/research.ts rankFindings):
// that option is the card's recommended one ("I'm away" picks it). An unranked report recommends nothing.
export function researchItem(c: { projectId: string; cardId: string; topic: string; findings: string[]; top?: boolean }): RaiseInput {
  const topic = clip(c.topic, 80)
  const recommend = c.top && c.findings.length > 0
  return {
    ...(recommend ? { recommended: 0, recommendedWhy: 'The research ranked it as the top pick.' } : {}),
    source: 'research',
    key: researchKey(c.cardId),
    projectId: c.projectId,
    agentId: 'orchestrator',
    original: {
      question: topic ? `Which approach should it build on for ${topic}?` : 'Which approach should it build on?',
      reason: 'The research is done. Pick on its Prior art card in the chat.',
      impact: "Your orchestrator won't build it until you pick.",
      options: [...c.findings.slice(0, 4).map((f, i) => clip(f, 60) || `Option ${i + 1}`), BUILD_FRESH],
      subject: topic ? `Research: ${topic}` : 'Prior art research'
    },
    choicesOnly: true
  }
}

// Your pick on that item as the Prior art card's choice (null: nothing picked).
export function researchChoiceOf(r: Pick<AskRequest, 'answer' | 'original'>): { kind: 'use'; index: number } | { kind: 'fresh' } | null {
  const options = r.original.options ?? []
  const i = options.indexOf(r.answer ?? '')
  if (i < 0) return null
  return i === options.length - 1 ? { kind: 'fresh' } : { kind: 'use', index: i }
}

// ---- A thread is ready to check (Threads "Ready for review") ----
// One item each time a thread finishes with uncommitted changes (a thread that
// resumes and finishes again is a new one). Not raised for threads that
// finished long ago (e.g. at start-up), nor in the first moments after one
// finishes, when the orchestrator often picks it straight up again.

export const READY_RECENT_MS = 2 * 3600_000
export const READY_SETTLE_MS = 15_000
export const READY_BATCH_MS = 30_000

export const readyKey = (projectId: string, agentId: string, endedAt: number) => `ready:${projectId}:${agentId}:${endedAt}`

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// Web pages the thread committed itself (while it worked), not yet checked: worth a
// look side by side even though they're committed (src/shared/visualReview.ts).
export const committedPagesToCheck = (review: ThreadReview): boolean =>
  review.state === 'committed' && review.mark !== 'verified' && !!review.ownCommits?.length && !!review.ownFiles?.some(isUserPage)

// Should this thread's review raise a 'ready' item now?
// holding: it stopped to wait on its own background checks (workerInterimCore.ts): not finished.
export function shouldRaiseReady(run: Pick<AgentRun, 'endedAt' | 'handedOver' | 'end'>, review: ThreadReview | undefined, now: number, holding = false): boolean {
  if (holding) return false
  // Handed over to a fresh worker (leanCore.ts): its work isn't finished; the fresh one's card comes later.
  if (!run.endedAt || run.handedOver || !review || review.unknown) return false
  // Ended early (src/shared/workerEnd.ts): stopped on purpose isn't for review; failed is being picked back up.
  if (run.end && !(run.end.kind === 'stopped' && run.end.restored)) return false
  if (!(review.state === 'review' && review.uncommitted.length) && !committedPagesToCheck(review)) return false
  const age = now - run.endedAt
  return age >= READY_SETTLE_MS && age <= READY_RECENT_MS
}

// Why an open 'ready' item is no longer needed, or null while it still is.
export function readyClearWhy(review: ThreadReview | undefined, running: boolean): string | null {
  if (running) return 'The thread is working again.'
  if (!review) return null
  switch (review.state) {
    case 'review':
      return null
    case 'verified':
      return 'You marked it verified.'
    case 'committed':
      return committedPagesToCheck(review) ? null : 'Its changes were committed.'
    case 'resolved':
      return 'You closed the thread in Threads.'
    case 'waiting':
      return 'Its report asks you something instead.'
    default:
      return 'It has no changes left to check.'
  }
}

export function readyItem(t: {
  projectId: string
  agentId: string
  title: string
  endedAt: number
  report: string
  files: number
  paths?: string[] // the files it changed (repo-relative): where its changes are (readyState.ts)
  vibedeck?: boolean
  studioApp?: { id: string; name: string } | null // the changes are in an app attached to App Studio
  visual?: VisualCard | null // its web pages (or app) to compare before and after (threadScopeCore.ts)
  previewUrl?: string | null // a dev-server page from its report that answered just now
  doneCheck?: ReadyDoneCheck // "Not checked: …" and acceptance ticks (src/shared/doneCheck.ts)
  submittedRequest?: import('../shared/submittedRequest').SubmittedRequest
}): RaiseInput {
  const report = t.report.trim()
  const visual = t.visual ?? null
  const previewUrl = t.previewUrl || undefined
  const where = whereOfFiles(t.paths)
  // The card's plain lines: the report's own "For you" lines, else Evani.App's (readyWords.ts).
  const plain = readyWordsFor(report, { title: t.title, visual, previewUrl, studioApp: t.studioApp ?? null, vibedeck: t.vibedeck })
  const changed = t.files
    ? `It finished and changed ${plural(t.files, 'file')} that ${t.files === 1 ? "isn't" : "aren't"} committed yet.`
    : visual?.commits?.length
      ? 'It finished and committed its changes.'
      : 'It finished with changes.'
  // Commit codes are for Details only, never the card's face.
  const commits = !t.files && visual?.commits?.length ? `Commits: ${visual.commits.join(', ')}` : ''
  const context = [commits, report].filter(Boolean).join('\n\n')
  const compare = visual
    ? visual.review === 'pages'
      ? ` The card has a "Compare before & after" button that shows its ${plural(visual.pages, 'changed web page')} side by side with the changed words highlighted.`
      : ` The card has a "Compare before & after" button that opens App Studio's side-by-side review.`
    : previewUrl
      ? ` The card has an "Open in Browser" button for ${previewUrl} (the Browser tab).`
      : ''
  return {
    source: 'ready',
    key: readyKey(t.projectId, t.agentId, t.endedAt),
    projectId: t.projectId,
    agentId: t.agentId,
    thread: t.title,
    files: t.files,
    ...(t.vibedeck ? { vibedeck: true } : {}),
    ...(where ? { where } : {}),
    ...(t.studioApp ? { studioApp: t.studioApp } : {}),
    ...(visual ? { visual } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(t.doneCheck ? { doneCheck: t.doneCheck } : {}),
    ...(t.submittedRequest ? { submittedRequest: t.submittedRequest } : {}),
    plain,
    original: {
      question: `Check the work of "${clip(t.title, 120)}".`,
      reason: `${changed}${compare}`,
      impact: 'Nothing is waiting on it; its changes just stay unchecked until you look.',
      ...(context ? { context: context.length > MAX_CONTEXT ? `${context.slice(0, MAX_CONTEXT)}…` : context } : {})
    }
  }
}

// Several threads ready at once: one notification for the lot. The first is
// shown straight away; any more within the window are held, then shown as one
// ("3 threads ready to check", counting the whole burst). The window keeps
// going while they keep coming, so it's at most one notification per window.
export function createReadyBatcher<T>(d: { later(ms: number, fn: () => void): void; show(items: T[]): void; windowMs?: number }) {
  const windowMs = d.windowMs ?? READY_BATCH_MS
  let burst: T[] = []
  let held = 0
  let open = false
  const flush = () => {
    if (held) {
      held = 0
      d.show([...burst])
      d.later(windowMs, flush)
    } else {
      open = false
      burst = []
    }
  }
  return {
    add(item: T): void {
      burst.push(item)
      if (open) {
        held++
        return
      }
      open = true
      d.show([item])
      d.later(windowMs, flush)
    }
  }
}

// The words of a notification for several threads ready at once.
export function readyBatchText(threads: string[], projectNames: string[]): { title: string; body: string } {
  const where = [...new Set(projectNames)]
  return {
    title: `${threads.length} threads ready to check`,
    body: `${where.length === 1 ? `${where[0]}: ` : ''}${threads.map((t) => clip(t, 60)).join(' · ')}`
  }
}

// ---- When it's sorted, or already asked ----

const SLACK_MS = 2000

// A message to the orchestrator that counts as your answer to its question: one
// you sent (typed, a next step, a card's answer...), not one relayed to a thread
// or sent by Evani.App itself (resuming after an update, an account handoff).
export const answersQuestion = (options: { thread?: string; auto?: boolean }) => options.thread === undefined && !options.auto

// A thread finished with a question in its report. It isn't raised as well if
// the thread itself has an ask_user question open, or the orchestrator asked you
// (ask_user or its reply) since it finished: then that's the one item.
export function alreadyAsked(list: AskRequest[], projectId: string, agentId: string, endedAt: number): boolean {
  return list.some((r) => {
    if (r.projectId !== projectId) return false
    const source = r.source ?? 'ask'
    if (source === 'ask' && r.agentId === agentId && r.state === 'pending') return true
    const byOrchestrator = source === 'question' || (source === 'ask' && r.agentId === 'orchestrator')
    return byOrchestrator && r.createdAt >= endedAt - SLACK_MS
  })
}

// ---- What your answer becomes ----

const quoted = (r: AskRequest) => `"${clip(r.original.question, 160)}"`

// What the picked option does, in the card's own words ('' for a typed answer). The fixed card
// for an unclear decision says what its answer means for the agent instead (cardContract.ts).
function pickedEffect(r: AskRequest): string {
  const options = r.original.options ?? []
  const answer = (r.answer ?? '').trim()
  const fixed = unclearAnswerNote(options, answer)
  if (fixed) return fixed
  const i = options.findIndex((o) => answer === o || answer.startsWith(`${o} (`))
  const effect = i >= 0 ? r.original.optionDescriptions?.[i] : undefined
  return effect ? ` (What this choice does: ${effect})` : ''
}

// To a thread whose report asked (relayed by the orchestrator, which resumes it).
export function reportAnswerText(r: AskRequest): string {
  const effect = pickedEffect(r)
  // Decided while the user was away: the answer itself says it isn't theirs (src/shared/away.ts).
  if (r.auto && !r.auto.followUp) return `About the question in your report ${quoted(r)}: ${r.answer}${effect}`
  return `[Answer from the user] About the question in your report ${quoted(r)}: ${r.answer}${effect}`
}

// To the orchestrator, as your next message.
export function questionAnswerText(r: AskRequest): string {
  return `(Answering your question ${quoted(r)})\n${r.answer}`
}

// To the agent whose write was blocked, once you've allowed the folder.
export function allowedText(path: string): string {
  return `[From Evani.App] The user allowed this project to write in ${folderOf(path)}. You can try that write again.`
}

// ---- After you checked a thread's work (a 'ready' card) ----
// Looks good, or Needs changes with your words. It goes to the thread itself
// (the queue's thread relay, resuming it, as if typed in its box in Threads)
// while there's one to resume; otherwise to the orchestrator.

export const AFTER_CHECKING = '[From the user, after checking]'

export type CheckRoute = 'thread' | 'orchestrator'

// The thread is known and its transcript is there (so SendMessage can resume it).
export const checkRoute = (thread: { known: boolean; transcript: boolean }): CheckRoute =>
  thread.known && thread.transcript ? 'thread' : 'orchestrator'

const aboutThread = (title: string, to: CheckRoute) => (to === 'orchestrator' ? ` About the thread "${clip(title, 120)}":` : '')

export function readyGoodText(title: string, to: CheckRoute): string {
  return `${AFTER_CHECKING}${aboutThread(title, to)} The user checked it and it looks good.`
}

// Your words exactly as written; a screenshot is a file it can open with Read.
export function readyChangesText(title: string, to: CheckRoute, feedback: string, shot?: { path: string; url?: string }): string {
  const picture = shot
    ? `\n\n(A screenshot of ${shot.url && !/^https?:\/\//i.test(shot.url) ? shot.url : `the Browser tab${shot.url ? ` showing ${shot.url}` : ''}`} is attached: ${shot.path}. Open it with the Read tool to see it.)`
    : ''
  return `${AFTER_CHECKING}${aboutThread(title, to)}\n${feedback}${picture}`
}

// What answering a 'ready' card does (attention.ts passes the real parts in).
// Looks good is recorded here: the thread is marked verified and nothing is
// sent (checkReady turns "Needs changes" with only approving words into Looks
// good, src/shared/approval.ts), because resuming a finished worker just to hear "looks good" reloads its whole memory
// (docs/deterministic-audit.md). Real feedback still goes to the thread.
export async function actOnCheck(
  r: AskRequest,
  d: {
    thread(): { known: boolean; transcript: boolean; title?: string }
    markVerified(): Promise<void> | void
    sendToThread(text: string, images?: ImageAttachment[]): Promise<void> | void
    sendToOrchestrator(text: string, images?: ImageAttachment[]): Promise<void> | void
  },
  images: ImageAttachment[] = [] // pictures you attached to Needs changes, sent with your words
): Promise<'app' | CheckRoute> {
  const check = r.check
  if (!check || r.state !== 'answered') return 'app'
  if (check.verdict === 'good') {
    await d.markVerified()
    return 'app'
  }
  // Decided in App Studio, which already sent its request for changes: don't send a second one.
  if (check.via === 'studio') return 'app'
  const thread = d.thread()
  const to = checkRoute(thread)
  const title = thread.title || r.thread
  const words = readyChangesText(title, to, check.feedback ?? '', check.screenshot ? { path: check.screenshot, url: check.shotUrl } : undefined)
  const text = images.length ? `${words}\n\nThe user attached ${picturesLabel(images.length)} to this.` : words
  if (to === 'thread') await d.sendToThread(text, images)
  else await d.sendToOrchestrator(text, images)
  return to
}

// Which option was picked (choices-only items): its index, or -1.
export const pickedIndex = (r: AskRequest) => (r.original.options ?? []).indexOf(r.answer ?? '')
