// Switch the worker on a running job (the "Opus · high ▾" pill on a thread's row):
// a handshake takeover. The worker doing the job now writes a handoff note at its
// next step and ends its turn, then the orchestrator starts a fresh worker of the
// type you chose from that note, and Threads keeps it all on the SAME row (the
// new worker is linked to the old one, src/shared/threadChain.ts).
//
// It goes the same deterministic way as "Keep workers lean" (src/main/leanCore.ts):
//
//   requested   you picked a worker and confirmed; nothing has happened yet, so
//               you can still call it off (Cancel), or pick again (the last pick wins)
//   asked       the worker's next step was refused with a request for a handoff
//               note (never while it waits on you, asks you something or is about
//               to take a step that can't be undone)
//   handedOver  it ended its turn: the orchestrator was told to carry the job on
//               with the worker you chose, marked "(chosen by the user)"
//   started     the new worker started and is linked into the thread (the switch
//               is cleared from the old worker's run then)
//
// If it finishes on its own before it reaches a step where it can hand over, or
// Evani.App pauses it first, the switch is called off and the row says so.
// The state lives on the old worker's run (AgentRun.switchTo), so the window sees it
// with the rest of the thread. Pure, no runtime imports beyond workers.ts,
// handoffNote.ts, threadChain.ts and codexWorkerChoices.ts: tests/workerSwitch.test.mjs.
//
// A Codex job (a worker on an OpenAI account) switches among its own account's OpenAI models and
// efforts, never to a Claude preset: its target is "codex:<model>@<effort>" (codexWorkerChoices.ts),
// and the fresh worker starts on the same account through run_worker. Moving a job between Claude
// and OpenAI is never offered here (the owner decides that, on its account menu).

import { WORKER_MODEL_INFO, workerByName, workerLabel, type Worker } from './workers'
import { NOTE_IS_DATA, attrText as attr, carryOnBlock, handoffNoteRequest, looksLikeHandoffNote, noteBlock } from './handoffNote'
import { switchedWhy, threadLinkLine } from './threadChain'
import { dedupeLinks, unwrapParts } from './briefUnwrap'
import { codexModelDisplayName, codexTarget, codexTargetLabel, parseCodexTarget } from './codexWorkerChoices'

export type SwitchPhase = 'requested' | 'asked' | 'handedOver'

export interface WorkerSwitch {
  from: string // the worker type doing the job when you switched (e.g. "opus-high")
  to: string // the worker type you chose (e.g. "sonnet-medium"), or a Codex job's model and effort ("codex:gpt-6.1-terra@high")
  phase: SwitchPhase
  at: number // when you asked (a later pick keeps it)
}

// A plain remark on a thread whose switch was called off (shown for a while on its row).
export interface SwitchNote {
  text: string
  at: number
}

// "Sonnet · medium" (the Threads pill's words).
export function switchLabel(worker: string): string {
  const codex = parseCodexTarget(worker)
  if (codex) return codexTargetLabel(codex)
  const w = workerByName(worker)
  return w ? workerLabel(w, true) : worker
}
// "Sonnet" (the model alone).
const modelName = (worker: string): string => {
  const codex = parseCodexTarget(worker)
  if (codex) return codexModelDisplayName(codex.model)
  const w = workerByName(worker)
  return w ? WORKER_MODEL_INFO[w.model].short : worker
}

// What the row asks before it switches.
export const switchConfirmText = (to: string): string =>
  `Switch to ${switchLabel(to)}? The current worker writes a handover note, then ${modelName(to)} carries on in this same thread.`

// The handover's reason, as the plan bar's marker and the workers list say it.
export const switchWhy = (to: string): string => switchedWhy(switchLabel(to))

// ---- Asking for a switch ----

export interface SwitchRun {
  worker: string
  endedAt?: number
  paused?: boolean
  handedOver?: boolean
  sessionId?: string
  switchTo?: WorkerSwitch
  codexModel?: string // a Codex job: the OpenAI model it runs on
  effort?: string
}

// What a job runs as, in switch terms: its worker type, or (a Codex job) its model and effort.
export const switchCurrent = (r: Pick<SwitchRun, 'worker' | 'codexModel' | 'effort'>): string => (r.codexModel ? codexTarget(r.codexModel, r.effort) : r.worker)

export interface SwitchRequestInput {
  run: SwitchRun | undefined
  to: string
  roster: Worker[] // the project's enabled workers (Settings > Chat & agents > Worker models)
  // A Codex job: the model and effort targets its account offers (codexWorkerChoices.ts); the roster isn't used.
  codexChoices?: string[]
  pausing: string | null // why Evani.App is pausing this project's work right now (a restart, a pause), or null
  jobPaused: boolean // you paused this one job
  connected: boolean // its orchestrator is running (it starts the new worker)
  now: number
}

// ok with `next`: the switch to store on the run (null: take it off, i.e. you picked
// the current worker again while a switch was waiting). ok without `next`: nothing to do.
export type SwitchResult = { ok: true; next?: WorkerSwitch | null } | { ok: false; reason: string }

export const SWITCH_REFUSALS = {
  gone: "That job isn't in Threads any more.",
  finished: "This job has finished, so there's no worker to switch.",
  notOurs: "This job isn't one of the orchestrator's workers, so it can't be switched.",
  turnedOff: "That worker is turned off for this project (Settings > Chat & agents > Worker models).",
  codexOnly: "This job runs on OpenAI, so it can switch only to a model its OpenAI account offers and that is switched on in Settings > Chat & agents > Models.",
  jobPaused: 'This job is paused. Resume it first, then switch its worker.',
  disconnected: "The orchestrator isn't running, so nothing could start the new worker. Open the chat first.",
  writing: (to: string) => `It's already writing its handover note for ${switchLabel(to)}, so it can't stay on its current worker now.`,
  handingOver: (to: string) => `It's already handing over to ${switchLabel(to)}. Switch again once that worker has started.`,
  pausing: (why: string) => `${why} Switch workers once the work carries on.`
}

export function requestSwitch(i: SwitchRequestInput): SwitchResult {
  const r = i.run
  if (!r) return { ok: false, reason: SWITCH_REFUSALS.gone }
  const s = r.switchTo
  if (s?.phase === 'handedOver') return { ok: false, reason: SWITCH_REFUSALS.handingOver(s.to) }
  if (r.endedAt) return { ok: false, reason: SWITCH_REFUSALS.finished }
  const codex = !!r.codexModel
  if (r.sessionId || !workerByName(r.worker) || (codex ? !i.codexChoices?.length : !i.roster.length)) return { ok: false, reason: SWITCH_REFUSALS.notOurs }
  // The same worker: nothing to do, or (a switch was waiting) the last pick wins and it stays.
  if (i.to === switchCurrent(r)) {
    if (!s) return { ok: true }
    if (s.phase === 'asked') return { ok: false, reason: SWITCH_REFUSALS.writing(s.to) }
    return { ok: true, next: null }
  }
  // A Codex job stays with its provider: only its account's own models (never a Claude preset), and back.
  if (codex ? !i.codexChoices!.includes(i.to) : !i.roster.some((w) => w.name === i.to)) return { ok: false, reason: codex ? SWITCH_REFUSALS.codexOnly : SWITCH_REFUSALS.turnedOff }
  if (i.pausing) return { ok: false, reason: SWITCH_REFUSALS.pausing(i.pausing) }
  if (i.jobPaused || r.paused) return { ok: false, reason: SWITCH_REFUSALS.jobPaused }
  if (!i.connected) return { ok: false, reason: SWITCH_REFUSALS.disconnected }
  if (s && s.to === i.to) return { ok: true } // already on its way there
  // Two quick picks: the last one wins (an asked note simply goes to the new choice).
  return { ok: true, next: { from: s?.from ?? switchCurrent(r), to: i.to, phase: s?.phase ?? 'requested', at: s?.at ?? i.now } }
}

// Cancel: only before the note is asked for (after that the worker is already handing over).
export function cancelSwitch(s: WorkerSwitch | undefined): SwitchResult {
  if (!s) return { ok: true }
  if (s.phase === 'requested') return { ok: true, next: null }
  return { ok: false, reason: s.phase === 'asked' ? `It's already writing its handover note for ${switchLabel(s.to)}, so the switch can't be called off now.` : SWITCH_REFUSALS.handingOver(s.to) }
}

// ---- The worker's steps (PreToolUse) ----

const ASK_TOOLS = new Set(['mcp__vibedeck__ask_user', 'AskUserQuestion'])

export interface SwitchStepInput {
  switchTo: WorkerSwitch | undefined
  tool: string
  waitingOnUser: boolean // a question or permission of its is open
  irreversible: boolean // the step can't be undone (or goes outward)
  pausing: boolean // Evani.App is pausing it (a restart, a project or job pause): those have their own refusals
}

// 'ask': refuse this step with the note request (and from then on every step, until it stops).
export function switchStep(i: SwitchStepInput): 'ask' | 'none' {
  const s = i.switchTo
  if (!s || i.pausing) return 'none'
  if (s.phase === 'asked') return 'ask'
  if (s.phase !== 'requested') return 'none'
  if (ASK_TOOLS.has(i.tool) || i.waitingOnUser || i.irreversible) return 'none'
  return 'ask'
}

export const switchNoteRequest = (to: string): string =>
  handoffNoteRequest({
    who: 'worker',
    situation:
      `Evani.App: the user switched this job to ${switchLabel(to)} (worker ${to}), so this step was not run, and you will hand over to a fresh ${switchLabel(to)} worker. ` +
      "Nothing failed and you did nothing wrong. Don't retry the step and don't use any more tools. The new worker carries on from a short handoff note, so it doesn't have to reload everything you have read."
  })

// ---- Its turn ended (SubagentStop) ----

export type SwitchStop = 'none' | 'handover' | 'finishedFirst' | 'pausedOff'

export function switchStop(i: { switchTo: WorkerSwitch | undefined; pausing: boolean }): SwitchStop {
  const s = i.switchTo
  if (!s || s.phase === 'handedOver') return 'none'
  if (i.pausing) return 'pausedOff'
  return s.phase === 'asked' ? 'handover' : 'finishedFirst'
}

export const FINISHED_FIRST_NOTE = 'It finished before it reached a point where it could hand over, so it was not switched.'
export const PAUSED_OFF_NOTE = 'Evani.App paused this work, so the worker switch was called off. Pick the worker again once it carries on.'
export const NO_ORCHESTRATOR_NOTE = "The orchestrator wasn't running when it handed over, so the new worker couldn't start. Ask in the chat to carry it on."

// Whether the reply it ended with is a usable note.
export const isSwitchNote = (text: string | null | undefined): boolean => looksLikeHandoffNote(text)

// The new worker's prompt: who chose it, the note as data, the original task, and
// the line that links it into the same thread (the orchestrator passes the text
// inside the carry-on tag only, so the link has to be in here).
// The "Worker: … (chosen by the user)" line: a worker type, or (a Codex job) its worker type on the chosen OpenAI model.
function chosenWorkerLine(to: string, worker?: string): string {
  const codex = parseCodexTarget(to)
  if (!codex) return `Worker: ${to} (chosen by the user).`
  return `Worker: ${worker || 'the same worker'} on the OpenAI model ${codex.model}${codex.effort ? ` at ${codex.effort} effort` : ''} (${switchLabel(to)}, chosen by the user).`
}

export function switchBrief(o: { task: string; from: string; to: string; previousId: string; note: string | null; brief: string | null; continuation?: string; worker?: string }): string {
  const parts: string[] = []
  const { brief: unwrapped, links } = o.brief ? unwrapParts(o.brief) : { brief: '', links: [] }
  const brief = unwrapped.trim()
  if (o.note) {
    parts.push(
      `You are taking over a task from another worker ("${o.task}"). The user switched this job from ${switchLabel(o.from)} to ${switchLabel(o.to)}, so it stopped at a safe point and wrote the handoff note below; you carry on from there with a fresh memory.`,
      chosenWorkerLine(o.to, o.worker),
      "Its changes are already in the project folder, including ones that aren't committed: keep them, and never revert, reset or discard them. " +
        'Look at the files the note names before changing anything, then finish the task without redoing what is done, and run the checks before you report.',
      NOTE_IS_DATA,
      noteBlock(o.note),
      brief
        ? `The original task, word for word:\n"""\n${brief}\n"""`
        : "The original task's full text isn't available here: the orchestrator gave it in its Agent call for the previous worker."
    )
  } else {
    parts.push(
      `The user switched this job ("${o.task}") from ${switchLabel(o.from)} to ${switchLabel(o.to)}, so Evani.App asked the worker before you to hand over; it stopped without a usable note, so the text below says where to look.`,
      chosenWorkerLine(o.to, o.worker),
      (o.continuation ?? '').trim() || 'Look at the files changed in the project folder to see where it got to, then finish the task and run the checks before you report.'
    )
  }
  parts.push(...dedupeLinks([...links.filter((l) => o.note || !(o.continuation ?? '').includes(l)), threadLinkLine(o.previousId)]))
  return parts.join('\n\n')
}

export const SWITCH_LABEL = '[Evani.App: you switched a job to another worker]'

// What the orchestrator is told: start the worker the user chose with exactly this prompt.
export function switchMessage(o: { agentId: string; from: string; to: string; task: string; prompt: string; noted: boolean; worker?: string }): string {
  const codex = parseCodexTarget(o.to)
  if (codex) {
    // A Codex job: the same worker type on the same OpenAI account, on the model and effort the user picked.
    const worker = o.worker || 'opus-high'
    return (
      `${SWITCH_LABEL} The user switched the OpenAI model on "${attr(o.task)}" from ${switchLabel(o.from)} to ${switchLabel(o.to)}, so Evani.App asked ${o.agentId} to hand over` +
      (o.noted ? ' and it ended its turn with a handoff note.' : "; it ended its turn without a usable note, so the carry-on below says where to look.") +
      ' Its work is not finished and nothing failed: its last reply is not its final report. ' +
      `Model: ${codex.model}${codex.effort ? `, effort ${codex.effort}` : ''} (chosen by the user). That choice is binding: use exactly that model and effort, not the one before and not another. ` +
      `Carry it on now: call run_worker (or run_worker_on_account) with subagent_type "${worker}", model "${codex.model}"${codex.effort ? `, effort "${codex.effort}"` : ''}, description "${attr(o.task)}", ` +
      "and the text inside the <continue> tags below, word for word, as its prompt. It starts on the same OpenAI account. Don't SendMessage the old worker. Then carry on as usual.\n" +
      carryOnBlock({ worker, task: o.task, previousId: o.agentId }, o.prompt)
    )
  }
  return (
    `${SWITCH_LABEL} The user switched the worker on "${attr(o.task)}" from ${o.from} to ${o.to}, so Evani.App asked ${o.agentId} to hand over` +
    (o.noted ? ' and it ended its turn with a handoff note.' : "; it ended its turn without a usable note, so the carry-on below says where to look.") +
    ' Its work is not finished and nothing failed: its last reply is not its final report. ' +
    `Worker: ${o.to} (chosen by the user). That choice is binding: use exactly that worker, not the one before and not another. ` +
    `Carry it on now: call the Agent tool with subagent_type "${o.to}", description "${attr(o.task)}", ` +
    "and the text inside the <continue> tags below, word for word, as its prompt. Don't SendMessage the old worker. Then carry on as usual.\n" +
    carryOnBlock({ worker: o.to, task: o.task, previousId: o.agentId }, o.prompt)
  )
}

// The chat's short version of that message.
export const switchShown = (task: string, to: string): string =>
  `You switched “${task.replace(/\s+/g, ' ').trim()}” to ${switchLabel(to)}: the worker handed over, and ${switchLabel(to)} carries on in the same thread.`

// ---- What the row shows ----

export const HANDED_OVER_STALE_MS = 15 * 60_000 // no new worker after this long: stop showing "Handing over…"
export const NOTE_SHOWN_MS = 60 * 60_000

export interface SwitchView {
  text: string
  cancellable: boolean
}

// The row's "Switching to …" line, or null.
export function switchView(run: { endedAt?: number; switchTo?: WorkerSwitch }, now: number): SwitchView | null {
  const s = run.switchTo
  if (!s) return null
  const to = switchLabel(s.to)
  if (s.phase === 'handedOver') return run.endedAt && now - run.endedAt < HANDED_OVER_STALE_MS ? { text: `Handing over to ${to}…`, cancellable: false } : null
  if (run.endedAt) return null // stopped some other way (Stop): nothing is switching
  if (s.phase === 'asked') return { text: `Switching to ${to}: writing its handover note…`, cancellable: false }
  return { text: `Switching to ${to} at its next step…`, cancellable: true }
}

// Whether a thread whose worker has ended still counts as working (it's handing over).
export const handingOver = (run: { endedAt?: number; switchTo?: WorkerSwitch }, now: number): boolean => run.switchTo?.phase === 'handedOver' && !!switchView(run, now)

export const switchNoteShown = (note: SwitchNote | undefined, now: number): string => (note && now - note.at < NOTE_SHOWN_MS ? note.text : '')
