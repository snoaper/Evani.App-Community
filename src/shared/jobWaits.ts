// Stage 5 S1, "waiting is a wait, never a block" (docs/refactor/stage5-job-core.md 2.4, 10.4 S1; the owner's words:
// "Jobs can't be blocked just because they're waiting, they just wait until they can do what they need to do").
//
// Every wait is recorded on the helper's run (AgentRun.wait) by the part of Evani.App that made it wait (a card of
// yours, a blocked step that names what it waits for, other work, the usage pause, the update, a review …), with
// what it waits for (jobCore's WaitFor: one named thing, each kind with the thing that ends it). The job record gets
// the same wait (wait.began / wait.ended) through the store. Behind Stage 2's switch jobs.waits:
//   off     nothing is recorded; every screen reads as before.
//   shadow  (the default until proven) waits are recorded with mode "shadow" and compared with what today's screens
//           show (src/main/jobWaits.ts); nothing the owner sees changes.
//   on      every screen reads "Waiting for …" (an owner wait under Waiting for you, linked to its card), never
//           "blocked", "Pending action", "Stopped before finishing", "tried N times" or Try again; the repair desk,
//           the stall watch, the heartbeat and the end-of-run tries leave it alone; it carries on by itself when the
//           thing arrives.
// The mode is stamped on each wait (and stamped again when the switch moves), so the window, list_threads and the
// phone (which receive the runs) read the same answer without asking for the switch.
//
// Pure: no Electron, no fs (tests/jobWaits.test.mjs). The renderer, the main process and the phone use it.

import { waitWords, type WaitFor, type WaitKind, type YouAbout } from './jobCore'
import { classifyBlock, plainWhy } from './stepBlock'

export type WaitMode = 'shadow' | 'on'
// Which part of Evani.App recorded it.
export type WaitSource = 'card' | 'step' | 'dependency' | 'usage' | 'update' | 'review' | 'device' | 'model' | 'internet' | 'slot' | 'service'

export interface RunWait {
  for: WaitFor
  since: number
  by: WaitSource
  mode: WaitMode
  // Its helper's session ended while it waited: the wait still holds (an agent ending is an event on its task, never
  // a state of it: design 2.5). Set by the desk, for the timeline and the row; nothing counts it as a stop.
  sessionEnded?: number
}

// The last wait, once it ended: what arrived, in plain words ("Resumed after your decision").
export interface WaitEndedMark { at: number; kind: WaitKind; words: string; mode: WaitMode }

export const WAITS_SWITCH = 'jobs.waits'

// The few fields the rules read (an AgentRun, or a part of one).
export interface WaitRun {
  wait?: RunWait
  archived?: unknown
  resolved?: unknown
  end?: { kind: string; restored?: boolean }
}

// The wait that holds it for every screen: recorded, switched on, and the run neither stopped by you nor archived.
// (A paused run is Paused: readers check the pause first.)
export function heldWait(r: WaitRun | undefined | null): RunWait | undefined {
  const w = r?.wait
  if (!w || w.mode !== 'on' || !w.for) return undefined
  if (r!.archived || r!.resolved || (r!.end?.kind === 'stopped' && !r!.end.restored)) return undefined
  return w
}
// It waits for you (and isn't paused): the Threads tab's Waiting for you, whatever else its run says.
export const waitsForYou = (r: WaitRun & { paused?: unknown }): boolean => heldWait(r)?.for.kind === 'you' && !r.paused
// Its last move for the status chip's quiet clock: its last step, or the moment its wait ended (a wait is never quiet
// time: the stall time counts from when it carries on, THREADS-067).
export const lastMove = (r: { lastAt?: number; waitEnded?: WaitEndedMark }): number | undefined => (r.lastAt || r.waitEnded?.at ? Math.max(r.lastAt ?? 0, r.waitEnded?.at ?? 0) : undefined)
// Any recorded wait (shadow or on): what S1 records, whether or not it is shown.
export const recordedWait = (r: WaitRun | undefined | null): RunWait | undefined => (r?.wait?.for ? r.wait : undefined)
// The run as S1 would show it with the switch on (the shadow comparison).
export const asOn = <T extends WaitRun>(r: T): T => (r.wait ? { ...r, wait: { ...r.wait, mode: 'on' as const } } : r)
// The run as today's screens show it (no wait read).
export const asToday = <T extends WaitRun>(r: T): T => {
  if (!r.wait) return r
  const { wait: _w, ...rest } = r as T & { wait?: RunWait }
  return rest as T
}

export const isYouWait = (w: WaitFor | undefined): w is Extract<WaitFor, { kind: 'you' }> => w?.kind === 'you'

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}
const pad = (n: number) => String(n).padStart(2, '0')
export const clockOf = (ms: number): string => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }

// The one line a waiting job shows, everywhere (row, chip, list_threads, the phone): "Waiting for <what>". A usage
// wait with a known reset says when it carries on (ACCOUNTS-038).
export function waitLine(w: WaitFor, now?: number): string {
  if (w.kind === 'usage' && w.resetsAt && (now === undefined || w.resetsAt > now)) return `${waitWords(w)}, carries on about ${clockOf(w.resetsAt)}`
  return waitWords(w)
}

// Where the Threads tab files it and the label childProgress gives it (today's section words: waiting = "Waiting on
// you", awaiting = "Waiting").
export const WAIT_LABEL_YOU = 'waiting on you'
export const WAIT_LABEL_TASK = 'waiting for other work'
export const WAIT_LABEL = 'waiting'
export function waitSection(w: WaitFor): { section: 'waiting' | 'awaiting'; label: string } {
  if (w.kind === 'you') return { section: 'waiting', label: WAIT_LABEL_YOU }
  if (w.kind === 'task') return { section: 'awaiting', label: WAIT_LABEL_TASK }
  return { section: 'awaiting', label: WAIT_LABEL }
}

// The status chip (src/shared/runStatus.ts): its word, its short text and its tooltip.
export function waitChip(w: WaitFor, now?: number): { you: boolean; text: string; tip: string } {
  const line = waitLine(w, now)
  const text = clip(line, 64)
  const then = w.kind === 'you' ? 'It carries on by itself once you answer.' : 'It carries on by itself when that arrives.'
  return { you: w.kind === 'you', text, tip: `${line}. ${then}` }
}

// What arrived when a wait ends, for the row and the timeline. Never a restart, a try or a failure.
export function waitEndedWords(w: WaitFor): string {
  switch (w.kind) {
    case 'you': return w.about === 'decision' || w.about === 'choice' ? 'Resumed after your decision' : 'Resumed after your answer'
    case 'task': return `Resumed: “${clip(w.title, 80)}” finished`
    case 'usage': return 'Resumed: usage is back'
    case 'update': return 'Resumed: Evani.App started again'
    case 'review': return 'Resumed: the review is in'
    case 'device': return 'Resumed: the device is free'
    case 'internet': return 'Resumed: the connection is back'
    case 'model': return `Resumed: ${clip(w.name, 60)} answers again`
    case 'slot': return 'Resumed: the slot is free'
    case 'service': return `Resumed: ${clip(w.name, 60)} answers again`
  }
}

// Words that must never be shown for a waiting job (THREADS-003, THREADS-069, THREADS-070, DELIVERY-027, PHONE-037).
export const NEVER_FOR_A_WAIT = ['blocked', 'pending action', 'stopped before finishing', 'tried', 'try again', 'failed', 'stuck', "couldn't finish", 'needs help', 'interrupted']
export function forbiddenIn(text: string): string[] {
  const t = String(text ?? '').toLowerCase()
  return NEVER_FOR_A_WAIT.filter((w) => t.includes(w))
}

// ---- A blocked step's own words, read as what it waits for (or not a wait at all) ----

// "I'm waiting for …", "on hold: …", "waiting for the owner's decision: …" → the thing itself, in plain words.
export function waitQuestion(text: string | undefined): string {
  let t = clip(text, 400)
  for (let i = 0; i < 3; i++) {
    t = t
      .replace(/^\s*on hold\s*[:,-]\s*/i, '')
      .replace(/^I['’]?m (?:waiting|blocked)(?: on| for)?\s+/i, '')
      .replace(/^(?:a decision only you can make|your (?:answer|decision|OK|ok|go-ahead))\s*[:.,-]?\s*/i, '')
      .replace(/^(?:waiting for|waits for|awaiting|blocked on|needs?)\s+(?:you(?:r)?|the (?:owner|user)['’]?s?|chris['’]?s?)\s*(?:decision|answer|ok|reply|approval|go-ahead|call)?\s*(?:on|about|whether|to)?\s*[:.,-]?\s*/i, '')
  }
  t = t.replace(/\.$/, '').trim()
  return plainWhy(t, 200) || clip(t, 200)
}

const CUE = String.raw`(?:wait(?:s|ing)?(?: for| on| until)?|awaiting|until|on hold|held (?:for|until)|pending|after|once|needs?)`
const OWNER = /\b(?:you|the owner|owner['’]?s|the user|user['’]?s|chris['’]?s?|the human|a human)\b/i
const OWNER_WAIT = new RegExp(String.raw`\b${CUE}\b[^.;!?]{0,40}\b(?:you|the owner|owner['’]?s|the user|user['’]?s|chris['’]?s?|the human)\b`, 'i')
const USAGE_WAIT = new RegExp(String.raw`\b(?:usage (?:limit|pause|ran out|is (?:out|used up))|rate[- ]limit(?:ed)?|out of usage|quota)\b|\b${CUE}\b[^.;!?]{0,30}\b(?:usage|the (?:limit|reset)|limit resets?)\b`, 'i')
const UPDATE_WAIT = new RegExp(String.raw`\b${CUE}\b[^.;!?]{0,30}\b(?:restart(?:\s*(?:&|and)\s*update)?|the (?:app )?update|evani\.?app (?:to )?(?:restart|update|start again)|pause all and quit)\b`, 'i')
const REVIEW_WAIT = new RegExp(String.raw`\b${CUE}\b[^.;!?]{0,30}\b(?:the |its |a |my )?(?:review(?:er)?|qq ?(?:loop|check|review)|request_review)\b|\breview (?:is )?(?:queued|pending|due|never came back|hasn'?t (?:run|come back|started))\b`, 'i')
const INTERNET_WAIT = /\b(?:offline|no (?:internet|network|connection)|(?:internet|network|connection) (?:is )?(?:down|lost|unreachable|back)|wait(?:ing)? for (?:the )?(?:internet|network|connection))\b/i
const DEVICE_WAIT = new RegExp(String.raw`\b${CUE}\b[^.;!?]{0,30}\b(?:the |a )?(?:test (?:phone|device|tablet)|device (?:lease|queue)|phone to be free)\b`, 'i')

const ABOUT: Record<string, YouAbout> = { access: 'sign-in', outward: 'outward', decision: 'decision', human: 'decision' }

// What a blocked step waits for, from its own words: a decision, a sign-in or an OK only you can give (a wait for you);
// usage, the update, a review, the internet or a test device (waits that end by themselves); null when it names
// nothing to wait for (a real problem: a missing file, a failing command …: today's path, the orchestrator helps).
// Other running work is matched separately, against the project's threads (dependencyWait.ts matchWaitTarget).
export function waitFromWords(text: string | undefined): WaitFor | null {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return null
  // Evani.App's own pauses first: "waiting for the usage reset" is never a question for you.
  if (USAGE_WAIT.test(t) && !OWNER.test(t)) return { kind: 'usage' }
  if (UPDATE_WAIT.test(t) && !OWNER.test(t)) return { kind: 'update', why: 'update' }
  const c = classifyBlock(t)
  if (c.genuine) return { kind: 'you', about: ABOUT[c.kind] ?? 'decision', question: waitQuestion(t) }
  if (OWNER_WAIT.test(t)) return { kind: 'you', about: 'decision', question: waitQuestion(t) }
  if (REVIEW_WAIT.test(t)) return { kind: 'review', why: clip(waitQuestion(t), 160) || 'its review is due' }
  if (INTERNET_WAIT.test(t)) return { kind: 'internet' }
  if (DEVICE_WAIT.test(t)) return { kind: 'device', device: 'the test device' }
  return null
}

// What a card waits on you for, by its kind (src/shared/askUser.ts AskSource). null: nothing waits on you (a heads-up,
// a "ready to check", a report, a failure notice).
const CARD_ABOUT: Record<string, YouAbout | null> = {
  ask: 'choice', question: 'question', permission: 'permission', blocked: 'folder-write', publish: 'publish', evani: 'publish',
  xpost: 'outward', xlogin: 'sign-in', mail: 'key', modeluse: 'paid-model', research: 'research', restart: 'restart',
  realinput: 'permission', desktop: 'permission', tabaccess: 'access', browsersite: 'access', lookguard: 'permission', schedule: 'choice',
  studio: 'choice', qqloop: 'choice', resource: 'choice', reset: 'choice', device: 'access', brief: 'choice',
  ready: null, report: null, failed: null, build: null
}
export function cardAbout(source: string | undefined): YouAbout | null {
  const s = source ?? 'ask'
  return Object.hasOwn(CARD_ABOUT, s) ? CARD_ABOUT[s] : 'choice'
}

// ---- The shadow comparison: what S1 would show beside what today shows ----

export interface Shown { section: string; label: string; chip: string; line: string }
export type WaitVerdict = 'agree' | 'expected' | 'unexpected'
const FINISHED = new Set(['review', 'verified', 'committed', 'resolved'])
// Today's answer for a recorded wait is wrong when it reads as a stop, a try or a holding place (the specification's
// THREADS-003/069/070, DELIVERY-027); S1's answer must name the wait. A wait recorded on work today counts as
// finished, or S1 showing anything but a wait, is unexpected (a fault to fix before the switch goes on).
export function compareShown(today: Shown, s1: Shown): { verdict: WaitVerdict; why?: string } {
  const s1Waits = s1.section === 'waiting' || s1.section === 'awaiting'
  if (!s1Waits) return { verdict: 'unexpected', why: 'S1 shows a recorded wait as something other than waiting' }
  // S1's own words (its label; the line and chip carry the wait's thing, which for a card is your decision's words).
  const s1Bad = forbiddenIn(s1.label)
  if (s1Bad.length) return { verdict: 'unexpected', why: `S1's words say "${s1Bad[0]}" for a wait` }
  if (today.section === s1.section && today.chip === s1.chip && today.line === s1.line) return { verdict: 'agree' }
  if (FINISHED.has(today.section)) return { verdict: 'unexpected', why: 'a wait recorded on work today shows as finished' }
  const bad = forbiddenIn(`${today.label} ${today.chip} ${today.line}`)
  if (today.section === 'failed' || bad.length) return { verdict: 'expected', why: 'a wait shown as blocked, failed, stopped or tried (THREADS-003, THREADS-069, THREADS-070, DELIVERY-027)' }
  if (today.section === 'working') return { verdict: 'expected', why: 'a wait shown as working (THREADS-005, THREADS-067)' }
  return { verdict: 'expected', why: 'a wait now says what it waits for (THREADS-060, THREADS-067)' }
}
