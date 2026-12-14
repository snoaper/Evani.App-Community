// "Unhide browser" on a test browser that has no window at all (headless, no
// debugging port): there is nothing to show, so the button asks instead. It
// sends a ready-made message, with no typing, to whoever is running that browser,
// asking them to run it with a visible window. If that would lose progress, it
// first shows what would be lost and lets you choose (src/shared/reveal.ts has the
// other kinds of Unhide; the panel is components/RevealButton.tsx).
//
// Pure words and decisions, no Electron: tests load this file.
//
//   pickRecipient   a worker thread that was working when the browser started (the
//                   only one that could have started it), else the project's orchestrator
//   askMessage      the message that is sent
//   planAsk         send now, or show a confirmation first (the recipient is mid-turn)
//   answerAsk       carry out the choice; Cancel sends nothing

import type { SendMode } from './types'

export interface AskRun {
  id: string // the worker's agent id (what the orchestrator relays to)
  task: string // the short description it was given
  startedAt: number
  endedAt?: number
  paused?: boolean
  reachable?: boolean // false: not one of the orchestrator's workers (e.g. an App Studio edit): it can't be messaged
}

export type AskRecipient = { kind: 'thread'; agentId: string; title: string } | { kind: 'orchestrator' }

// What the window needs to know to ask: filled in by the main process (reveal:askInfo).
export interface AskInfo {
  projectId: string
  projectName: string
  recipient: AskRecipient
  busy: boolean // the recipient is mid-turn (a worker is working, or the orchestrator is replying)
  workersWorking: number // workers of this project working right now
}

// A little before the browser started still counts (the two clocks differ slightly).
const START_SLACK_MS = 5_000

export function isWorking(r: AskRun): boolean {
  return !r.endedAt && !r.paused
}

// Who is running a browser that started at `browserStart` (0: unknown)? A worker that
// was working then, when there's exactly one of them; with none or several, nobody can
// tell, so the project's orchestrator is asked and passes it on to the right worker.
export function pickRecipient(runs: readonly AskRun[], browserStart: number): AskRecipient {
  const could = runs.filter((r) => r.reachable !== false && isWorking(r) && (!browserStart || r.startedAt <= browserStart + START_SLACK_MS))
  if (could.length === 1) return { kind: 'thread', agentId: could[0].id, title: shortTitle(could[0].task) }
  return { kind: 'orchestrator' }
}

export function shortTitle(text: string, max = 48): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t || 'a worker'
}

// "14:05"
export function clockTime(ms: number): string {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}

export interface AskFacts {
  recipient: AskRecipient
  projectName: string
  label: string // the browser's short name, e.g. "Test browser (Chrome, headless)"
  pid: number
  startedAt: number // 0: unknown
}

// The ready-made message. Plain, specific, and it says how to show it safely.
export function askMessage(f: AskFacts): string {
  const what = `${f.label}${f.startedAt ? `, started ${clockTime(f.startedAt)}` : ''}, process ${f.pid}`
  const how = 'Please run it with a visible window (headed, placed on screen, no real mouse or keyboard) when it is safe, and say in chat when it is showing.'
  if (f.recipient.kind === 'thread') {
    return `The user wants to watch the test browser you're running (${what}). ${how} If that browser isn't yours, say so in chat and carry on.`
  }
  return `The user wants to watch the test browser running for ${f.projectName} (${what}). If one of your workers is running it, pass this on to that worker; otherwise do it yourself. ${how}`
}

// ---- What happens on click ----

export const ASK_WORDS = {
  restart: 'Restart it visible',
  next: 'Show it next run',
  cancel: 'Cancel',
  title: 'Restart the test run with a visible window?',
  noOwner: "This browser runs with no window at all, and Evani.App can't tell which project started it, so there's nobody to ask.",
  tip: 'This browser has no window at all. This asks whoever is running it to run it again with a visible window, so you can watch.',
  failed: "Couldn't send the message."
}

export interface AskPlan {
  kind: 'send' | 'confirm'
  // Only for 'confirm':
  title?: string
  who?: string // "The worker “Fix the login”" / "The Gauntlet orchestrator"
  effects?: string[]
  restartLabel?: string
  nextLabel?: string
  cancelLabel?: string
}

export function whoWords(recipient: AskRecipient, projectName: string): string {
  return recipient.kind === 'thread' ? `The worker “${recipient.title}”` : `The ${projectName} orchestrator`
}

// Nothing to lose when the recipient is idle: send at once. Mid-turn, showing the
// browser means stopping and restarting the run it is part of, so say so first.
export function planAsk(info: Pick<AskInfo, 'recipient' | 'projectName' | 'busy' | 'workersWorking'>): AskPlan {
  // The orchestrator may be idle while its workers run the tests in the background.
  const running = info.busy || (info.recipient.kind === 'orchestrator' && info.workersWorking > 0)
  if (!running) return { kind: 'send' }
  return {
    kind: 'confirm',
    title: ASK_WORDS.title,
    who: whoWords(info.recipient, info.projectName),
    effects: ['The test run now in progress will be stopped and started again with a visible window.', 'Anything it found so far in this run is lost.', 'The worker carries on afterwards.'],
    restartLabel: ASK_WORDS.restart,
    nextLabel: ASK_WORDS.next,
    cancelLabel: ASK_WORDS.cancel
  }
}

export type AskChoice = 'send' | 'restart' | 'next' | 'cancel'

export interface AskDeps {
  // The existing message paths (preload: sendChat / sendToThread).
  sendChat(projectId: string, text: string, mode: SendMode): Promise<unknown>
  sendToThread(projectId: string, agentId: string, text: string, mode: SendMode): Promise<unknown>
}

// The short note shown in the panel once it's sent.
export function sentNote(recipient: AskRecipient, projectName: string, queued: boolean): string {
  const to = recipient.kind === 'thread' ? `the worker “${recipient.title}”` : `the ${projectName} orchestrator`
  return queued ? `Queued for ${to}: it will be asked to show it after its current work.` : `Asked ${to} to show it.`
}

// Carry out the choice. Cancel sends nothing and changes nothing (null). "Show it
// next run" queues the message (sent when the current turn ends); the rest send now.
export async function answerAsk(choice: AskChoice, info: AskInfo, facts: Omit<AskFacts, 'recipient' | 'projectName'>, deps: AskDeps): Promise<string | null> {
  if (choice === 'cancel') return null
  const mode: SendMode = choice === 'next' ? 'queue' : 'steer'
  const text = askMessage({ ...facts, recipient: info.recipient, projectName: info.projectName })
  if (info.recipient.kind === 'thread') await deps.sendToThread(info.projectId, info.recipient.agentId, text, mode)
  else await deps.sendChat(info.projectId, text, mode)
  return sentNote(info.recipient, info.projectName, mode === 'queue')
}
