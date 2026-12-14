// Move a running job to the owner's other PC (docs/job-handoff.md): the words, the view the window gets, which PCs
// can take a job now (the icon's PCs), and the handoff messages between two PCs with their checks. No Electron, no
// Node: the window, the main process and the tests share it.

export const HANDOFF_CONFIRM_MS = 30_000 // the box confirms by itself after this (the owner's default)
export const HANDOFF_HELLO_MS = 60_000 // a PC whose Evani.App said nothing for longer isn't offered
export const HANDOFF_POLL_MS = 5_000 // how often an open Agenda asks which PCs can take a job

// What the window knows of a PC: its place in the list and its name, never its id (docs/sync-with.md section 8).
export interface HandoffPc {
  n: number
  name: string
}

// One PC as the sync engine knows it, for the icon's rule.
export interface HandoffPeerFacts {
  pc: string
  name: string
  linked: boolean // Evani.Link: paired and its link is ready
  synced: boolean // this project is synced with it on both sides ('on')
  helloAt: number // its Evani.App's last hello
  version: string
  account: string // a hash of the Evani account it is signed in to
  takes: boolean // not paused or updating
  open: boolean // this project takes work there
  jobsHere: boolean // its "Let my other PC run jobs on this PC" is on for this PC
}

// Why a PC can't take a job now, in plain words; '' when it can. The receiver checks again on the offer.
export function handoffBlockedWhy(p: HandoffPeerFacts, mine: { version: string; account: string }, now: number): string {
  if (!p.linked) return `${p.name} isn’t connected through Evani.Link right now`
  if (!p.synced) return `this project isn’t synced with ${p.name}`
  if (!p.helloAt || now - p.helloAt > HANDOFF_HELLO_MS) return `Evani.App isn’t open on ${p.name}`
  if (!mine.account || p.account !== mine.account) return `${p.name} is signed in to another Evani account`
  if (p.version !== mine.version) return `${p.name} runs another version of Evani.App`
  if (!p.jobsHere) return `${p.name} has “Let my other PC run jobs on this PC” switched off`
  if (!p.takes || !p.open) return `${p.name} is paused or closed to new work`
  return ''
}

export const handoffTargets = (peers: readonly HandoffPeerFacts[], mine: { version: string; account: string }, now: number): HandoffPeerFacts[] =>
  peers.filter((p) => !handoffBlockedWhy(p, mine, now))

// The icon's PCs: the ones that can take a job now, and the other linked PCs this project isn't synced with yet (a move
// to one of those sets up the project's sync first, with both PCs' yes: docs/job-handoff.md section 1a).
export interface HandoffChoice {
  pc: string
  name: string
  needsSync: boolean
}
export function handoffChoices(peers: readonly HandoffPeerFacts[], linked: readonly { pc: string; name: string; state: string }[], mine: { version: string; account: string }, now: number): HandoffChoice[] {
  const ready = handoffTargets(peers, mine, now).map((p) => ({ pc: p.pc, name: p.name, needsSync: false }))
  const more = linked.filter((l) => l.state !== 'on' && !ready.some((r) => r.pc === l.pc)).map((l) => ({ pc: l.pc, name: l.name, needsSync: true }))
  return [...ready, ...more]
}

// ---- Where a handoff stands, as the window shows it ----

// pending: waiting for a safe moment; packing: the work is being packed; offered: sent, waiting for the other PC to
// hold it; moving: this PC gave it up and told the other PC to start (it starts once that arrives); moved: it runs
// there; failed / cancelled: it carries on here.
export type HandoffPhase = 'pending' | 'packing' | 'offered' | 'moving' | 'moved' | 'failed' | 'cancelled'

export interface HandoffView {
  projectId: string
  jobKey: string // the request's group id in the Agenda
  name: string // the other PC
  phase: HandoffPhase
  line: string // the row's plain line
  waitingFor?: string
  canCancel: boolean // "Keep it here" (before the commit point)
  canTakeBack: boolean // "Take it back" (after it, while the other PC hasn't said it started)
  at: number
}

export const HANDOFF_LABEL = {
  icon: (name: string) => `Move this job to ${name}`,
  iconMany: 'Move this job to another PC',
  keep: 'Keep it here',
  takeBack: 'Take it back',
  moveNow: 'Move now',
  dontMove: 'Don’t move'
}

export function handoffBoxText(task: string, name: string): string {
  return `Move “${task}” to ${name}? It waits until each helper finishes the step it is on and its work is saved, then ${name} carries on from there with its history. This PC stops working on it.`
}

export const countdownText = (ms: number): string => `Moves by itself in ${Math.max(0, Math.ceil(ms / 1000))} s`

export function handoffLine(v: Pick<HandoffView, 'phase' | 'name' | 'waitingFor'> & { why?: string }): string {
  switch (v.phase) {
    case 'pending':
      return `Moving to ${v.name} at the next safe moment${v.waitingFor ? `: ${v.waitingFor}` : '…'}`
    case 'packing':
      return `Moving to ${v.name}: packing its work…`
    case 'offered':
      return `Moving to ${v.name}: sending its work…`
    case 'moving':
      return `Moving to ${v.name}: waiting for ${v.name} to start it${v.waitingFor ? ` (${v.waitingFor})` : ''}`
    case 'moved':
      return `Running on ${v.name}`
    case 'failed':
      return `Couldn’t move it to ${v.name}: ${trimDot(v.why || 'it didn’t answer')}. It carries on here; nothing was lost.`
    case 'cancelled':
      return `Not moved: ${trimDot(v.why || 'you kept it here')}. It carries on here.`
  }
}

const trimDot = (s: string) => s.replace(/[.\s]+$/, '')

// What waits, in a few plain words.
export function waitingWords(o: { inStep: number; turn: boolean; other: string[] }): string {
  const parts: string[] = []
  if (o.inStep) parts.push(o.inStep === 1 ? 'waiting for 1 helper to finish its step' : `waiting for ${o.inStep} helpers to finish their steps`)
  if (o.turn) parts.push('waiting for the orchestrator to finish its turn')
  parts.push(...o.other)
  return parts.join('; ')
}

// ---- The messages (inside the sync engine's `handoff` message, channel evani.sync) ----

export type HandoffMsg =
  | { t: 'offer'; id: string; epoch: number; title: string; fileId: string; size: number; sha256: string; models: string[]; helpers: number }
  | { t: 'want'; id: string; epoch: number }
  | { t: 'ready'; id: string; epoch: number }
  | { t: 'refuse'; id: string; epoch: number; why: string }
  | { t: 'go'; id: string; epoch: number }
  | { t: 'started'; id: string; epoch: number }
  | { t: 'cancel'; id: string; epoch: number }
  | { t: 'cancelled'; id: string; epoch: number; started: boolean }

export const HANDOFF_MAX_BYTES = 512 * 1024 * 1024 // one package
const HEX32 = /^[0-9a-f]{32}$/
const SHA = /^[0-9a-f]{64}$/
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max)

export function parseHandoff(m: unknown): HandoffMsg | null {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null
  const o = m as Record<string, unknown>
  if (typeof o.id !== 'string' || !HEX32.test(o.id) || !Number.isSafeInteger(o.epoch) || (o.epoch as number) < 1 || (o.epoch as number) > 1_000_000) return null
  const id = o.id
  const epoch = o.epoch as number
  switch (o.t) {
    case 'offer': {
      if (typeof o.fileId !== 'string' || !HEX32.test(o.fileId) || typeof o.sha256 !== 'string' || !SHA.test(o.sha256)) return null
      if (!Number.isSafeInteger(o.size) || (o.size as number) <= 0 || (o.size as number) > HANDOFF_MAX_BYTES) return null
      const models = (Array.isArray(o.models) ? o.models : []).map((x) => text(x, 80)).filter(Boolean).slice(0, 20)
      const helpers = Number.isSafeInteger(o.helpers) && (o.helpers as number) >= 0 ? Math.min(o.helpers as number, 100) : 0
      return { t: 'offer', id, epoch, title: text(o.title, 200) || 'A job', fileId: o.fileId, size: o.size as number, sha256: o.sha256, models, helpers }
    }
    case 'refuse':
      return { t: 'refuse', id, epoch, why: text(o.why, 300) || 'it couldn’t take it' }
    case 'cancelled':
      return typeof o.started === 'boolean' ? { t: 'cancelled', id, epoch, started: o.started } : null
    case 'want':
    case 'ready':
    case 'go':
    case 'started':
    case 'cancel':
      return { t: o.t, id, epoch }
    default:
      return null
  }
}
