// Held for the owner (ORCH-33 has the rule): finished work that waits for the owner's yes always has a lasting card,
// and nothing forgets it. Shred project (12 Nov 2026) was finished, held for his yes with no card, filed as finished,
// and found only when he asked.
//
//   heldItem          the card: a 'report' card keyed held:<project>:<agent>:<endedAt>, choices only (Yes, go ahead /
//                     Not yet), so "I'm away" never decides it (src/shared/away.ts planAutoOnce) and it has no Dismiss.
//                     A pending card is saved and survives a restart (askUserCore LIVE_ONLY leaves 'report' out).
//   heldAnswerText    what the orchestrator gets when he answers (only his own answer approves anything)
//   staleHeld         held cards still open whose last showing is over HELD_STALE_MS (24 h) old: shown to him again
//   heldBriefLine     the held cards still open, for the orchestrator's turn (fresh per session, when they change,
//                     and again each day one waits): it lists them, so a compacted memory can't forget them
//   heldReturnCount   how many wait, for the welcome-back notice after "I'm away"
//   createHeldWatch   an orchestrator reply that holds work for him with no card: reminded once (decisionRule.ts),
//                     and if the next turn still raised none (and didn't say "Not held."), Evani.App raises the held
//                     card itself, only when it can name the job; otherwise it asks the orchestrator once, no card
//
// Electron-free (tests/heldForOwner.test.mjs); attention.ts and orchestrator.ts wire it.

import type { AskRequest } from '../shared/askUser'
import { coversChoice, type DecisionRecord } from '../shared/decisionRule'
import { HELD_STALE_MS, NOT_HELD_REPLY, heldKey, isHeldKey, saysNotHeld } from '../shared/heldForOwner'
import { isPlainText } from '../shared/plainWords'
import { ownerHoldIn } from '../shared/ceoMode'
import type { RaiseInput } from './askUserCore'

export { HELD_STALE_MS, NOT_HELD_REPLY, heldForOwnerLine, heldKey, isHeldKey, saysNotHeld } from '../shared/heldForOwner'

export const HELD_OPTIONS = ['Yes, go ahead', 'Not yet'] as const
export const HELD_REASON = 'It is finished, but it is held until you say yes.'
export const HELD_IMPACT = 'Nothing more happens to it until you answer, and this card stays until you do.'
const oneLine = (s: string) => s.replace(/`+/g, '').replace(/\s+/g, ' ').trim()
const clip = (s: string, max: number) => {
  const t = oneLine(s)
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}
// A whole plain sentence or nothing: a card line never ends cut off or carries jargon (ASK-03).
const sentence = (s: string, max: number): string => {
  const t = oneLine(s).replace(/^[-*✓✔]\s*/, '').replace(/\*+/g, '')
  if (!t || t.length > max || !isPlainText(t)) return ''
  return /[.!?]$/.test(t) ? t : `${t}.`
}

export const isHeldCard = (r: Pick<AskRequest, 'key'>): boolean => isHeldKey(r.key)
export const openHeld = (list: readonly AskRequest[], projectId?: string): AskRequest[] =>
  list.filter((r) => r.state === 'pending' && isHeldCard(r) && (!projectId || r.projectId === projectId))

// ---- Who held it (CEO mode, OWN-13; the security reviews' M3 and M1) ----
// CEO mode may say Yes to finished work a rule held for the owner's yes, never to work the owner himself held ("no 0.5.3
// without the Disk space update"), however old his hold and whatever the record says. Fail closed: a hold is the
// owner's unless the code raising it knows a rule made it. The only such sign is the hold's own sentence naming the rule
// that holds that work for his yes (HOLD_RULE_IDS: "publishing waits for your go-ahead (ASK-02)"), and even then any
// sign of his own hold makes it his: in the sentence or the report, in the helper's brief, in his own messages of the
// last day, or a hold of his Evani.App keeps for good (ownerHolds.ts, `lasting`). ceoPlan reads 'rule' only, and only in
// a project with no lasting hold of his.

// The rules that hold finished work for the owner's yes and that CEO mode answers for him (OWN-13): asking before
// publishing, deploying, pushing, sharing or anything outward (the owner's design, 2026-11-19: only spending money stays
// his, so REPO-02 pushes and REPO-09 Commons sends are CEO mode's too). Never a rule about spending money.
export const HOLD_RULE_IDS: readonly string[] = ['ASK-02', 'ASK-22', 'SAFE-01', 'TOOL-05', 'TOOL-14', 'ORCH-18', 'REPO-02', 'REPO-09']
const RULE_ID_IN = new RegExp(String.raw`(?<![A-Z0-9-])(${HOLD_RULE_IDS.join('|')})(?![0-9])`)

/** Words that hold something (a hold, a pause, "not yet", "don't publish", "no X without"), in the owner's or a brief's words. */
export const OWNER_HOLD_WORDS =
  /\b(hold|holds|held|holding|on hold|pause[ds]?|stop(ped|s)?|wait (for|until|till) (me|my|him|his|the owner|chris)|don'?t (merge|publish|release|ship|deploy|push|launch|go live|put \w+ live|start|switch|turn)|do not (merge|publish|release|ship|deploy|push|launch|start|switch|turn)|not yet|not until|until I|before I|ask me (first|before)|my (ok|okay|yes|approval|go-?ahead|say-?so|word)|without (my|his|the owner'?s|chris'?s)|no [\w.' -]{1,40} without|leave (it|this|that|them) (for|to) me|keep (it|this|that|them) (back|held|waiting|parked)|leave (it|this|that|them|the [\w.' -]{1,40}) (for now|alone|as it is|be)|not now|not for now|park (it|this|that|them|the)|shelve\w*|on ice|hang on|hold off)\b/i

// `holdsKnown`: the owner's holds in the project are known (ownerHolds.ts: filled from his earlier messages and his own
// answer on the "old holds" card). Not set: a hold he gave before Evani.App kept them could be this one, so it is his
// (the third review's M4: "no 0.5.3 without the Disk space update" was older than the store).
export function heldOriginOf(t: { line: string; report?: string; brief?: string | null; ownerWords?: readonly string[]; lasting?: readonly string[]; holdsKnown?: boolean }): 'owner' | 'rule' {
  // Only a hold whose own sentence names the rule that made it can be a rule's.
  if (!RULE_ID_IN.test(String(t.line ?? ''))) return 'owner'
  if (ownerHoldIn(t.line) || ownerHoldIn(t.report ?? '')) return 'owner'
  // The helper's brief holding anything (quoting him or not: "Chris: no 0.5.3 without ..."): his.
  const brief = String(t.brief ?? '')
  if (OWNER_HOLD_WORDS.test(brief) || ownerHoldIn(brief)) return 'owner'
  // His own messages in the project lately: any hold in them.
  if ((t.ownerWords ?? []).some((w) => OWNER_HOLD_WORDS.test(String(w ?? '')))) return 'owner'
  // Any hold of his that Evani.App keeps for good, in this project: it can't be told which work it holds, so all of it.
  if ((t.lasting ?? []).some((w) => String(w ?? '').trim())) return 'owner'
  // His older holds aren't known yet: it could be one of them (fail closed).
  if (t.holdsKnown !== true) return 'owner'
  return 'rule'
}

export interface HeldInput {
  // Who held it (heldOriginOf), recorded on the card for CEO mode. Unset: unknown, so CEO mode leaves it to the owner.
  origin?: 'owner' | 'rule'
  projectId: string
  agentId: string // the helper whose work is held ('orchestrator' when the orchestrator holds it itself)
  title: string // the thread's task, as the Threads tab shows it
  endedAt: number // when it finished (ms), so a later finish is a card of its own
  line: string // the sentence that says it waits for his yes (heldForOwnerLine)
  report?: string // its report or reply, for Details
  // ASK-23, the orchestrator's hold: the job its sentence is about (heldJobOf); unset: the project's name, last resort.
  subject?: string
  finished?: string // what was finished, one plain sentence (unset: read from the report)
  projectName?: string
}

// ---- What the card says (ASK-23: which job, what was finished, what is held and why, what each choice does) ----

// What is held, read from the sentence that holds it, in plain words (never "branch", "merge" or "commit" on its face).
const HELD_KINDS: { re: RegExp; held: string; yes: string }[] = [
  { re: /\bnot (?:yet )?(?:been )?published\b|\bpublish(?:ing)?\s+(?:still\s+)?waits?\b|\bpublish it\b|\bpublish(?:ing)?\b[^.]{0,40}\b(?:is |stays )?held\b/i, held: 'it is not published yet', yes: 'publishes it' },
  { re: /\bnot (?:yet )?(?:been )?released\b|\brelease\s+(?:still\s+)?waits?\b|\brelease it\b|\brelease\b[^.]{0,40}\b(?:is |stays )?held\b/i, held: 'it is not released yet', yes: 'releases it' },
  { re: /\bnot (?:yet )?(?:been )?(?:switched|turned) on\b|\b(?:switch|turn) it on\b/i, held: 'it is not switched on yet', yes: 'switches it on' },
  { re: /\bnot (?:yet )?live\b/i, held: 'it is not live yet', yes: 'puts it live' },
  {
    re: /\bnot (?:yet )?(?:been )?(?:merged|added|committed|included)\b|\bnot in (?:your|the) app\b|\bon its own branch\b|\bmerge\s+(?:still\s+)?waits?\b|\b(?:add|merge|land|include) it\b/i,
    held: 'it is not added to your app yet',
    yes: 'adds it to your app'
  }
]
export function heldKindOf(text: string): { held: string; yes: string } {
  for (const k of HELD_KINDS) if (k.re.test(text)) return { held: k.held, yes: k.yes }
  return { held: '', yes: 'carries it on' }
}

// What the orchestrator will do on Yes, in its own words, when the held sentence says it ("Shall I merge the mail fix?",
// "I'll wait for your yes before I restart the build server"): a plain verb phrase, or '' when it doesn't say.
const ACTIONS: RegExp[] = [
  /\b(?:do you want me to|would you like me to|want me to|shall I|should I|can I)\s+(?:go ahead and\s+)?([^?\n]{4,100})\?/i,
  /\bbefore I\s+([^.,;:!?\n]{4,100})/i,
  /\b(?:once|when|after|as soon as) (?:you|he|the owner) (?:approve[sd]?|say(?:s)? yes|give[sn]? (?:the )?(?:go-ahead|ok)|ok(?:ay)?s? it)[^,.;]{0,40},\s*(?:then\s+)?I(?:'|’)ll\s+([^.;:!?\n]{4,100})/i,
  /\bI(?:'|’)ll\s+([^.,;:!?\n]{4,100}?)\s+(?:once|when|after|as soon as)\s+(?:you|he|the owner)\b/i
]
export function heldAction(line: string): string {
  const t = oneLine(line)
  for (const re of ACTIONS) {
    const raw = re.exec(t)?.[1]?.trim()
    if (!raw) continue
    const act = raw
      .replace(/\s+(?:now|for you|right away|straight away)$/i, '')
      .replace(/\bmy\b/gi, 'its')
      .replace(/\bme\b/gi, 'it')
      .trim()
    if (act.length >= 4 && isPlainText(act)) return act
  }
  return ''
}

// Why it is held, when the words say so plainly ("because it deletes data").
export function heldBecause(text: string): string {
  const why = /\bbecause\s+([^.;:!?\n]{4,140})/i.exec(oneLine(text))?.[1]?.trim() ?? ''
  return why && isPlainText(why) ? `because ${why}` : ''
}

// What was finished: the report's What's different line, else its first plain statement that isn't the hold itself.
export function heldFinished(report: string | undefined, line: string): string {
  const text = String(report ?? '')
  const diff = /^\s*\**what(?:'|’)s different\**:?\**\s*(.+)$/im.exec(text)?.[1]
  const fromDiff = diff ? sentence(diff.split(/(?<=[.!?])\s+/)[0] ?? '', 220) : ''
  if (fromDiff) return fromDiff
  const held = oneLine(line)
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(?:```|>|\||#)/.test(raw)) continue
    for (const part of raw.split(/(?<=[.!?])\s+/)) {
      const t = sentence(part, 220)
      if (!t || t.length < 20 || /\?$/.test(t) || held.includes(oneLine(part)) || oneLine(part).includes(held)) continue
      if (/^(?:what to check|what it means|acceptance|nothing to try)\b/i.test(t)) continue
      return t
    }
  }
  return ''
}

// The job's name: the thread's task, else the job the orchestrator's sentence is about.
const nameOf = (t: Pick<HeldInput, 'agentId' | 'title' | 'subject'>): string =>
  oneLine(t.agentId === 'orchestrator' ? t.subject || t.title || '' : t.title || t.subject || '')

// The card's headline: the work by its job's name.
export function heldQuestion(t: Pick<HeldInput, 'agentId' | 'title' | 'subject' | 'projectName'>): string {
  const name = nameOf(t)
  if (!name && t.projectName?.trim()) return `Go ahead with the work your orchestrator is holding in ${clip(t.projectName, 60)}?`
  if (!name) return 'Go ahead with the finished work your orchestrator is holding for you?'
  return `Go ahead with “${clip(name, 90)}”?`
}

// The card's plain lines: what it is about, why it is held, and what each choice does.
export function heldWords(t: HeldInput): { subject: string; situation: string; reason: string; effects: [string, string] } {
  const name = nameOf(t)
  const subject = name ? clip(name, 90) : t.projectName?.trim() ? `Work in ${clip(t.projectName, 60)}` : 'Work in this project'
  const quoted = `“${subject}”`
  const orchestrator = t.agentId === 'orchestrator'
  const who = orchestrator ? 'Your orchestrator' : 'A helper'
  const finished = t.finished?.trim() ? sentence(t.finished, 220) : heldFinished(t.report, t.line)
  const kind = heldKindOf(`${t.line} ${(t.report ?? '').slice(0, 4000)}`)
  const because = heldBecause(t.line) || heldBecause(t.report ?? '')
  // Last resort (nothing says what was finished): name the job and quote the sentence that held it, when it is plain.
  const said = sentence(t.line, 240)
  const situation = finished
    ? `${who} finished ${quoted}. ${finished}`
    : said
      ? `${who} wrote about ${quoted}: “${said.replace(/[.!]$/, '')}”.`
      : `${who} says ${quoted} is finished.`
  const reason = kind.held
    ? `It is held for your yes: ${kind.held}${because ? `, ${because}` : ''}.`
    : `It waits for your yes before it goes any further${because ? `, ${because}` : ''}.`
  const action = kind.yes === 'carries it on' ? heldAction(t.line) : ''
  const yes = kind.yes === 'carries it on' ? `carries ${quoted} on` : kind.yes.replace(/\bit\b/, quoted)
  const effects: [string, string] = [
    action
      ? `For ${quoted}, your orchestrator will ${action} now, as ${orchestrator ? 'it' : 'the helper'} described.`
      : `Your orchestrator ${yes} now, the way ${orchestrator ? 'it described' : 'the helper described'}.`,
    `${quoted} stays held and nothing changes; it goes on your Next steps list so it isn’t forgotten.`
  ]
  return { subject, situation, reason, effects }
}

export function heldItem(t: HeldInput): RaiseInput {
  const words = heldWords(t)
  const details = [`Held because: ${clip(t.line, 300)}`, t.report?.trim() ? `Its report:\n${t.report.trim()}` : ''].filter(Boolean).join('\n\n')
  return {
    source: 'report',
    key: heldKey(t),
    projectId: t.projectId,
    agentId: t.agentId,
    ...(t.origin ? { heldOrigin: t.origin } : {}),
    thread: t.title || 'Orchestrator',
    original: {
      question: heldQuestion(t),
      reason: words.reason,
      impact: HELD_IMPACT,
      options: [...HELD_OPTIONS],
      optionDescriptions: [...words.effects],
      situation: words.situation,
      subject: words.subject,
      context: details.length > 1500 ? `${details.slice(0, 1499)}…` : details
    },
    // Only his click: no free answer to guess from, no Dismiss, and never decided while he is away. No recommendation
    // (ASK-23): a fixed held card can't show one, and Evani.App never nudges unseen work through.
    choicesOnly: true,
    cardRules: 1
  }
}

// The job an orchestrator's held sentence is about: the project's thread whose task its words name (the newest of
// them), with what that thread finished. When the sentence names none, the whole reply may name it, but only when it
// names exactly one thread (a reply about several jobs can't say which one is held). Null when it can't be told.
export function heldJobOf(line: string, runs: readonly { task: string; summary?: string; endedAt?: number }[], reply?: string): { title: string; finished?: string } | null {
  let named = runs.filter((r) => r.task?.trim() && coversChoice(line, { text: r.task }))
  if (!named.length && reply?.trim()) {
    const inReply = runs.filter((r) => r.task?.trim() && coversChoice(reply, { text: r.task }))
    if (new Set(inReply.map((r) => oneLine(r.task).toLowerCase())).size === 1) named = inReply
  }
  if (!named.length) return null
  const run = [...named].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0]
  const finished = heldFinished(run.summary, line)
  return { title: oneLine(run.task), ...(finished ? { finished } : {}) }
}

// A card that already stands for this decision, open or answered lately (decisionSettleCore.ts decisionRecords): then
// the sentence is only pointing at it ("still waits for your answer on the card"), and no held card is raised.
export const heldCovered = (line: string, records: readonly DecisionRecord[]): boolean => records.some((r) => coversChoice(line, r))

// His answer, for the orchestrator (what it may do with it: see ORCH-33).
export function heldAnswerText(r: Pick<AskRequest, 'answer' | 'thread' | 'agentId' | 'original' | 'question' | 'decidedBy' | 'auto' | 'id' | 'heldOrigin'>): string {
  const yes = oneLine(String(r.answer ?? '')).startsWith(HELD_OPTIONS[0]) // the option, then any words he added
  const what = r.agentId === 'orchestrator' ? 'the work you held for him' : `the held work of the thread "${r.thread}" (worker ${r.agentId})`
  const held = /Held because: ([^\n]+)/.exec(r.original?.context ?? '')?.[1]
  const because = held ? ` It was held because: "${held}".` : ''
  // CEO mode (OWN-13): the owner chose to let the orchestrator decide, so its Yes carries on work a rule held, never
  // a hold he ordered himself (or one that can't be told), whatever decided it (M3; ceoPlan keeps those for him).
  if (r.auto?.ceo && yes && (r.heldOrigin !== 'rule' || ownerHoldIn(`${r.original?.question ?? ''}\n${r.original?.context ?? ''}`)))
    return `[From Evani.App] The held-work card about ${what} was settled in CEO mode, but the owner held it himself (or it can't be told), so it approves nothing: keep it held for his own answer.${because}`
  if (r.auto?.ceo && yes)
    return (
      `[Decided in CEO mode for the owner, not his own click] "${oneLine(String(r.answer))}" to "${r.original?.question || r.question}". ` +
      `Carry ${what} on now (start a worker for it as its report describes; say in the brief that CEO mode decided it).${because}`
    )
  if ((r.decidedBy && r.decidedBy !== 'user') || r.auto)
    return `[From Evani.App] The held-work card about ${what} was settled without the owner's own click, so it approves nothing: keep it held and ask him again with a card.${because}`
  if (yes)
    return (
      `Owner's card answer (his own click): "${oneLine(String(r.answer))}" to "${r.original?.question || r.question}". ` +
      `This approves exactly ${what}, nothing wider: carry it on now (start a worker for it as its report describes; quote this answer in the brief).${because}`
    )
  return (
    `Owner's card answer (his own click): "${oneLine(String(r.answer ?? HELD_OPTIONS[1]))}" to "${r.original?.question || r.question}". ` +
    `Keep ${what} held and do nothing with it. Evani.App put it on his Next steps list, so don't ask again until he raises it.${because}`
  )
}

// The Next steps entry for "Not yet": it stays visible on his list.
export function heldNextStep(r: Pick<AskRequest, 'thread' | 'agentId'>): { title: string; detail: string } {
  const name = r.agentId === 'orchestrator' || !r.thread ? 'held work from your orchestrator' : clip(r.thread, 90)
  return { title: `Waiting for your yes: ${name}`, detail: 'Finished and held for your yes. Send this step when you want it carried on.' }
}

// When it was last put in front of him: raised, or shown again.
const lastShown = (r: Pick<AskRequest, 'createdAt' | 'updatedAt'>) => Math.max(r.createdAt ?? 0, r.updatedAt ?? 0)

// Held cards still open that haven't been in front of him for over a day: shown to him again (and to the orchestrator).
export function staleHeld(list: readonly AskRequest[], now: number, staleMs = HELD_STALE_MS): AskRequest[] {
  return openHeld(list).filter((r) => now - lastShown(r) >= staleMs)
}

const ageWords = (ms: number): string => {
  const h = Math.floor(ms / 3600_000)
  if (h < 1) return 'under an hour'
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`
  return `${Math.floor(h / 24)} days`
}

const itemLine = (r: AskRequest, now: number) => `- "${r.thread}" (worker ${r.agentId}), waiting ${ageWords(now - (r.createdAt ?? now))}: ${r.original?.question || r.question}`

// The held cards still open in a project, for the orchestrator's turn (empty when none). No message of its own is
// sent when they go stale: an idle project never starts a turn by itself (ORCH-32); its next turn gets this line.
export function heldBriefLine(list: readonly AskRequest[], projectId: string, now: number): string {
  const open = openHeld(list, projectId)
  if (!open.length) return ''
  const stale = open.filter((r) => now - (r.createdAt ?? now) >= HELD_STALE_MS).length
  return (
    `Held for the owner (ORCH-33): ${open.length} finished ${open.length === 1 ? 'job waits' : 'jobs wait'} for his yes on ${open.length === 1 ? 'its card' : 'their cards'}` +
    `${stale ? ` (${stale} over a day)` : ''}. The cards stay until he answers; mention them when you sum up, never approve them yourself:\n` +
    open.map((r) => itemLine(r, now)).join('\n')
  )
}

// How often the line comes back while held cards stay open, even when nothing changed (a long session's memory is
// summed up now and then, and the summary may leave them out).
export const HELD_BRIEF_REPEAT_MS = 6 * 3600_000

// The briefing line when it is new for this session or has changed (a card came or went, or one passed a day), and
// again every HELD_BRIEF_REPEAT_MS while any stay open.
export function freshHeldLine(seen: Map<string, string>, projectId: string, sessionId: string, list: readonly AskRequest[], now: number): string {
  const open = openHeld(list, projectId)
  const ids = open.map((r) => `${r.id}:${now - (r.createdAt ?? now) >= HELD_STALE_MS ? 's' : 'f'}`).sort().join(',')
  const sig = ids ? `${ids}@${Math.floor(now / HELD_BRIEF_REPEAT_MS)}` : ''
  const key = `${projectId}\n${sessionId}`
  if ((seen.get(key) ?? '') === sig) return ''
  seen.set(key, sig)
  return sig ? heldBriefLine(list, projectId, now) : ''
}

// The card list for the orchestrator's turn line, handed in by askUserControl.ts at start-up, so orchestrator.ts reads
// it without loading the card controller itself (empty until then, e.g. in a test run without it).
let cardList: () => readonly AskRequest[] = () => []
export const setHeldCardList = (fn: () => readonly AskRequest[]): void => {
  cardList = fn
}
export const heldCardsNow = (): readonly AskRequest[] => {
  try {
    return cardList()
  } catch {
    return []
  }
}

// For the welcome-back notice: held cards still waiting for him.
export const heldReturnCount = (list: readonly AskRequest[]): number => openHeld(list).length

// ---- The orchestrator holds work in chat, with no card ----
// Its reply says work waits for his yes and it raised no card since his last message: the approval guard reminds it
// once (decisionRule.ts planApprovalNudge). If its next turn still raised none and no held card is open in the
// project, Evani.App raises the held card itself, so the hold can't stay in chat only. The owner writing about
// something else doesn't end the watch: Shred's hold sat in chat while he wrote about other things.

export interface HeldWatchDeps {
  // A card the orchestrator raised (ask_user) in the project since `since` (ms).
  askedSince(projectId: string, since: number): boolean
  // Any held card still open in the project.
  heldOpen(projectId: string): boolean
  raise(item: RaiseInput): void
  now(): number
  // ASK-23: the project's cards, open or answered lately (decisionRecords): a sentence one of them already covers is
  // only pointing at it, so nothing is raised. Unset: none.
  records?(projectId: string): readonly DecisionRecord[]
  // The job the held sentence (or its reply) is about, from the project's threads (heldJobOf). Unset or null: not found,
  // and then Evani.App raises no card of its own: a card that can't name its job is no use to him (24 Nov 2026).
  jobFor?(projectId: string, line: string, reply?: string): { title: string; finished?: string } | null
  // Asks the orchestrator, once, to send the card itself or say it isn't held: the "Decision card needed" route, used
  // only when the approval guard didn't already remind it about this hold.
  askWords?(projectId: string, line: string): void
  projectName?(projectId: string): string
  // The owner's own messages in the project lately (ownerSaid.ts), for who held it (heldOriginOf). Unset: none known.
  ownerWords?(projectId: string): readonly string[]
  // The holds the owner gave in his own messages in the project, kept for good (ownerHolds.ts); null while they aren't
  // known (his older holds not yet confirmed). Unset or null: not known, so a held card is his.
  ownerHolds?(projectId: string): readonly string[] | null
}

export const HELD_WORDS_ASK =
  'Evani.App can’t tell which job your held work is about, so it won’t make a card for it. If work really waits for the owner’s yes, send the card yourself now with ask_user: ' +
  'its situation (which job, what was finished), what is held and why, what happens on Yes and that nothing changes on Not yet. ' +
  `If it is already on a card, was only a status line, or describes an approval step that already exists (like the website's approval queue), reply only "${NOT_HELD_REPLY}"`

// What the watch did with a finished turn: 'watching' (a hold with no card, waiting for the next turn), 'asked' (the
// orchestrator asked, once, to send the card), 'raised' (Evani.App's own card, naming the job), 'cleared' (the
// orchestrator said nothing is held), 'dropped' (no job could be named and it was already asked once: no card), or null.
export type HeldWatchResult = 'raised' | 'watching' | 'asked' | 'cleared' | 'dropped' | null

export function createHeldWatch(d: HeldWatchDeps) {
  const pending = new Map<string, { line: string; reply: string; at: number; replyId: string; askedWords?: boolean }>()
  const covered = (projectId: string, line: string) => heldCovered(line, d.records?.(projectId) ?? [])
  return {
    // The orchestrator's turn ended with this reply; `line`: its held-for-owner sentence (heldForOwnerLine), if any.
    // `opts.reminded`: the approval guard already sent it the held-work reminder for this reply (decisionRule.ts
    // planApprovalNudge), so it has been asked once and isn't asked again.
    onReplyDone(projectId: string, reply: { id: string; text: string } | null, line: string | null, opts?: { reminded?: boolean }): HeldWatchResult {
      const was = pending.get(projectId)
      if (was && (d.askedSince(projectId, was.at) || d.heldOpen(projectId) || covered(projectId, was.line))) pending.delete(projectId)
      else if (was && reply?.id !== was.replyId) {
        // Its answer to the reminder: nothing is held (a status line, an approval step that already exists).
        if (saysNotHeld(reply?.text)) {
          pending.delete(projectId)
          return 'cleared'
        }
        const job = d.jobFor?.(projectId, was.line, was.reply) ?? null
        if (!job) {
          // Never a card that can't name its job: the orchestrator is asked once to send its own, and that is all.
          if (!was.askedWords && d.askWords && reply) {
            d.askWords(projectId, was.line)
            pending.set(projectId, { ...was, askedWords: true, replyId: reply.id })
            return 'asked'
          }
          pending.delete(projectId)
          return 'dropped'
        }
        pending.delete(projectId)
        const name = d.projectName?.(projectId)
        // The orchestrator holds it itself: his unless its words name the rule that held it and no hold of his is known.
        let origin: 'owner' | 'rule' | undefined
        try {
          const lasting = d.ownerHolds?.(projectId)
          origin = heldOriginOf({ line: was.line, report: was.reply, ownerWords: d.ownerWords?.(projectId) ?? [], lasting: lasting ?? [], holdsKnown: Array.isArray(lasting) })
        } catch {
          origin = undefined // can't be told: CEO mode leaves it to him
        }
        d.raise(
          heldItem({
            ...(origin ? { origin } : {}),
            projectId,
            agentId: 'orchestrator',
            title: '',
            endedAt: was.at,
            line: was.line,
            report: was.reply,
            subject: job.title,
            ...(job.finished ? { finished: job.finished } : {}),
            ...(name ? { projectName: name } : {})
          })
        )
        return 'raised'
      }
      if (!reply || !line || pending.has(projectId) || d.heldOpen(projectId) || covered(projectId, line)) return null
      pending.set(projectId, { line, reply: reply.text, at: d.now(), replyId: reply.id, ...(opts?.reminded ? { askedWords: true } : {}) })
      return 'watching'
    }
  }
}
