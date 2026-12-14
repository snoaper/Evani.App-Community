// The small PC badge on a synced job's messages in the chat (SyncJobCard.tsx, PcBadge.tsx): the owner, 20 Nov: "I just
// need some sort of small icon on the messages I send and the ones coming back, imagine that no matter where I am
// looking it is coming from the same person." One conversation: a message typed here and one typed on the other PC
// look the same apart from this badge. The words and tones live here so the PC's window and the phone say the same
// thing, and a test can hold them (tests/syncBadge.test.mjs).

import { problemWords, syncStepShort, type SyncJobCard, type SyncJobState, type SyncView } from './projectSync'

export type BadgeTone = 'working' | 'done' | 'problem' | 'waiting' | 'stopped'

const TONES: Record<SyncJobState, BadgeTone> = {
  deciding: 'waiting',
  waiting: 'waiting',
  placed: 'waiting',
  running: 'working',
  done: 'done',
  failed: 'problem',
  stopped: 'stopped',
  lost: 'problem'
}
export const toneOf = (state: SyncJobState): BadgeTone => TONES[state] ?? 'waiting'

export const STATE_WORDS: Record<SyncJobState, string> = { deciding: 'Choosing a PC', waiting: 'Waiting', placed: 'Starts in turn', running: 'Running', done: 'Done', failed: 'Error', stopped: 'Stopped', lost: 'PC offline' }

// A stable colour for a PC's name (0 to 359), so two PCs tell apart at a glance and the same PC always looks the same.
export function pcHue(name: string): number {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360
  return h
}

type LineCard = Pick<SyncJobCard, 'line' | 'typedHere' | 'typedOn' | 'on' | 'onHere' | 'state'>

// The job's line without its leading "Typed on X. " (the badge says where it was typed).
export function plainLine(card: LineCard): string {
  const from = `Typed on ${card.typedOn}. `
  return (!card.typedHere && card.line.startsWith(from) ? card.line.slice(from.length) : card.line).trim()
}

// ... and without a line that only repeats what the badge's dot already shows ("Running on X.", "Done on X."): the quiet
// status line under an answer keeps what is news.
export function quietLine(card: LineCard): string {
  const line = plainLine(card)
  const where = card.onHere ? 'this PC' : card.on || 'another PC'
  if (card.state === 'done' && line === `Done on ${where}.`) return ''
  if (card.state === 'running' && line === `Running on ${where}.`) return ''
  return line
}

// The badge's tooltip: where it was typed or where it ran, and how far it is.
export function badgeTitle(card: Pick<SyncJobCard, 'typedHere' | 'typedOn' | 'on' | 'onHere' | 'state' | 'pictures'>, part: 'typed' | 'ran'): string {
  if (part === 'typed') {
    const where = card.typedHere ? `this PC${card.typedOn ? ` (${card.typedOn})` : ''}` : card.typedOn
    const pics = card.pictures > 0 ? ` ${card.pictures === 1 ? 'Its picture stays' : `Its ${card.pictures} pictures stay`} on ${where}.` : ''
    return `Typed on ${where}.${pics}`
  }
  const where = card.onHere ? `this PC${card.on ? ` (${card.on})` : ''}` : card.on
  if (!where) return `${STATE_WORDS[card.state]}: no PC yet.`
  return `${STATE_WORDS[card.state]} on ${where}.`
}

// The tooltip of the badge on a message typed and answered on this PC (LocalPcBadge.tsx).
export const localBadgeTitle = (pc: string, part: 'typed' | 'ran'): string => `${part === 'typed' ? 'Typed' : 'Answered'} on this PC${pc ? ` (${pc})` : ''}.`

// ---- The words behind the icons (the owner, 19 Nov 2026: "a tool tip on the green computer, so it says what it actually
// means") ----
// What the badge's dot means, per tone. They are the colours projectSync.css gives each tone (.pc-badge[data-tone]): running
// pulses (its colour is the theme's accent, which differs per theme, so the words say "pulsing"), waiting is amber, done
// green, trouble red, stopped the plain grey of a dot with no tone colour.
export const DOT_KEY = 'pulsing = running now, amber = waiting or starts in turn, green = done, red = an error or the PC is offline, grey = stopped'
const DOT_HERE: Record<BadgeTone, string> = {
  working: 'this one pulses: it is running now',
  waiting: 'this one is amber: it is waiting, or starts in turn',
  done: 'this one is green: it is done',
  problem: 'this one is red: it ended with an error, or the PC went offline',
  stopped: 'this one is grey: it was stopped'
}

// The whole tooltip of a PC badge: what it says now (the headline), what the computer icon and its colour mean, and, on an
// answer's badge, what the dot means in every state and which one this is. `tone` is only given for a synced job's answer;
// the typed-message and this-PC badges have no dot.
export function badgeTooltip(headline: string, part: 'typed' | 'ran', tone?: BadgeTone): string {
  const lines = [headline, `The computer icon shows which PC ${part === 'typed' ? 'this message was typed on' : 'this answer comes from'}. Its colour belongs to that PC: the same PC always has the same colour.`]
  if (tone) lines.push(`The small dot shows how far the job is (${DOT_KEY}); ${DOT_HERE[tone]}.`)
  else lines.push('This project is synced with other PCs, so each message says which PC it was typed on or answered on.')
  return lines.join('\n')
}

// The "Synced with …" icon above the message box's old bar, now beside "Run on" in the message box: what the bar said, as
// the icon's accessible name (`label`) and its tooltip (`tip`), plus a problem when the sync can't work right now
// (Evani.Link off, its agent not answering, …) and each PC's own line, the same words the "Sync with…" window shows.
// `step` is whether the project's saved versions (git) are the same on both PCs (SAFE-42, src/shared/projectSync.ts
// syncStepShort: 'same version', 'bringing in…', 'catching up', 'not in step', or '' while there is nothing to say), with
// `stepTone` for the icon's colour; the word joins the name and each PC's step line joins the tooltip.
export type StepTone = 'same' | 'busy' | 'off' | ''
export function syncIconWords(v: Pick<SyncView, 'pcs' | 'problem'>): { label: string; tip: string; trouble: boolean; step: string; stepTone: StepTone } {
  const on = v.pcs.filter((p) => p.state === 'on')
  const names = on.map((p) => p.name)
  const list = names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
  const step = syncStepShort(on.map((p) => p.step))
  const stepTone: StepTone = !step ? '' : step === 'same version' ? 'same' : step === 'not in step' ? 'off' : 'busy'
  const label = `Synced with ${list}${step ? ` · ${step}` : ''}`
  const lines = [`Synced with ${list}.`, 'Prompts typed on any of these PCs show in this chat on all of them, and each prompt runs on exactly one PC (you choose which with “Run on”). No folder is copied.']
  for (const p of on) if (p.note) lines.push(`${p.name}: ${p.note}`)
  if (step) lines.push(`Saved versions: ${step}${step.endsWith('…') ? '' : '.'}`)
  for (const p of on) if (p.step?.line) lines.push(p.step.line)
  if (v.problem) {
    const w = problemWords(v.problem)
    lines.push(`${w.title}. ${w.text}`)
  }
  lines.push('To stop or change it, right-click the project in the sidebar › Sync with….')
  return { label, tip: lines.join('\n'), trouble: !!v.problem, step, stepTone }
}
