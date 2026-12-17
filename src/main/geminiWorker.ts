// A Gemini helper in the app: a real `agy` session on the person's own Google sign-in (Part 2 of
// docs/google-gemini.md). The run itself is geminiWorkerCore.ts (ACP, headless fallback); the rules are
// src/shared/geminiWorker.ts; this file starts it from workerAccount.ts runWorkerNow when the project's
// "Helpers in this project use Gemini" switch is on, shows it in Threads like other helpers, routes
// agy's permission asks to Evani.App's own Allow cards and hands its report to the orchestrator.
//
// SAFE-53: agy is started only after verifiedAgy (Google's install folder, signed by Google, unchanged),
// with listed arguments and an allowlisted environment; nothing here reads agy's sign-in. One Gemini
// helper at a time on this computer's Google sign-in; never scheduled or unattended; never a stand-in.

import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { Project } from '../shared/types'
import type { AcpProcess } from './agyAcpCore'
import { runGemini, geminiAskIds, geminiStepAnswer, GEMINI_RUN_TIMEOUT_MS, type GeminiRunResult } from './geminiWorkerCore'
import { GEMINI_ASK_FIRST_WORDS } from '../shared/askFirst'
import { GeminiSlot, geminiStartRefusal, isScheduledText, GEMINI_ONE_AT_A_TIME, GEMINI_RUN_WORDS, GEMINI_UNATTENDED_WHY } from '../shared/geminiWorker'
import { helperBudget } from './helperBudget'
import { agyArgsAllowed, agyEnv, runAgy, verifiedAgy } from './googleAgyCore'
import { agyDeps, agyLaunch, checkGoogle } from './googleAgy'
import { agyHeadline } from '../shared/googleAgy'
import { endRuns, getActivity, startOwnSessionRun, updateExternalRun, noteOwnSessionStep, confirmWorkerDelegation } from './activity'
import { addOwnSessionWorker, removeOwnSessionWorker } from './ownSessionWorkers'
import { markGeminiRun, unmarkGeminiRun } from './askFirstRuns'
import { killTree } from './killTree'
import { scheduledTurn } from './completionRequestBridge'
import { ceoOnForJob, moneyGuardHook } from './moneyGuard'
import { dataGuardHook } from './dataGuard'
import { appKillHook } from './appKillGuard'
import { keyGuardHookAsync } from './keyFolderGate'
import { browserLaunchHook } from './browserLaunchGuard'
import { readHookAnswer } from './gateChainCore'
import { safetyListCheck } from './procOwner'
import { cmdStartHook } from './cmdStartGuard'
import { deviceAdbHook } from './devicesTool'
import { burnGate } from './burnGate'
import { burning } from './burn'
import { codexPausedHook, codexSpendOrLiveHook } from './codexGuardCore'
import { codexPauseWords } from './codexHelperLive'
import { realInputKind } from '../shared/realInput'
import { awayOf } from '../shared/away'
import { getState } from './store'
import { projectBuildEnv } from './buildStorageCore'
import { workspaceStepEnd, workspaceStepStart } from './workspaceRouter'
import { fileCopyFor, requiredFileCopy } from './fileDeskEntry'
import { projectRuleScopeNote } from './projectRuleScope'
import { WORK_ENTRIES } from '../shared/bible/work'
import { geminiPermissionTool } from './geminiWorkerCore'
import * as chat from './chat'

const log = (line: string) => console.log(`[gemini] ${line}`)

// ACP does not use the SDK worker packet or offer rules_read.
const workRules = WORK_ENTRIES.filter(e => ['WORK-25', 'WORK-26', 'WORK-27', 'WORK-29'].includes(e.id))
  .map(e => `${e.core} (${e.id})`).join('\n')

// One slot for this computer's Google sign-in (agy keeps one).
const slot = new GeminiSlot()
export const geminiRunning = (): number => slot.running

export interface GeminiStart {
  request?: import('../shared/submittedRequest').SubmittedRequest | null
  worker: string
  task: string
  prompt: string
  requestText?: string // the request that started the job (a scheduled message is refused)
  callerRunId?: string // the run that asked for it (the orchestrator's own: none): its schedule and CEO mark count
  workspace?: { claim(runId: string): void; current(): boolean }
}

// Every Gemini helper's job is ask-first (SAFE-29's mark, src/shared/askFirst.ts GEMINI_ASK_FIRST_WORDS): only the
// person's own click allows one of its steps. Bypass, away answers, Burn mode and CEO mode never answer for them
// (review 4 M3, H1).

// What workerAccount.ts lends (its own helpers, so there is no import loop).
export interface GeminiDesk {
  newRunId(): string
  liveProject(p: Project): Project
  reportFor(o: { projectId?: string; runId: string; worker: string; task: string; accountLabel: string; report: string; failed?: string; stopped: boolean }): string
  reportJob(projectId: string, runId: string): { workerModelJob?: string }
}

type ToolText = { content: { type: 'text'; text: string }[]; isError?: boolean }
const text = (t: string, isError = false): ToolText => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

// Nobody there for real (review 5 M3): away mode, or Burn mode sending automatic messages. Its words, or null.
function nobodyThere(projectId: string): string | null {
  try {
    if (awayOf(getState().settings).on) return 'You are set as away, and a Gemini helper runs only while you are here (Google’s plans allow no unattended runs), so it was refused and stopped.'
    if (burning(projectId)) return 'Burn mode is on, and a Gemini helper runs only while you are here (Google’s plans allow no unattended runs), so it was refused and stopped.'
    return null
  } catch {
    return 'Evani.App couldn’t tell whether you are there, so the Gemini helper was refused.'
  }
}

// Evani.App's own checks on one Gemini step (review 4 H2): the hooks an OpenAI helper's steps pass (codexGuard.ts) and
// an admin command passes (adminPrompts.ts guardOf): CEO mode's money block, Evani.App's data, never closing Evani.App
// or deleting through a folder link (appKillHook, with linkedDepsGuard), the keys, browsers; then the safety list.
// A refusal's words, or null. A check that throws refuses (fail closed).
// Run in the step's own working folder (review 5 M2); with the chain's other checks too (review 5 L3): a visible window
// start (SAFE-16), a device not checked out (TOOL-12), the Burn gate, publishing live, a paused job, and the real mouse
// and keyboard (SAFE-02: refused outright, as a Gemini helper has no card for them).
export async function geminiStepGuard(p: Project, runId: string, tool: string, input: Record<string, unknown>, cwd: string = p.path): Promise<string | null> {
  const step = { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd, agent_id: runId, tool_use_id: '' }
  if (realInputKind(tool, input)) return 'A Gemini helper never uses your real mouse or keyboard, so the step was refused.'
  const reads = [
    moneyGuardHook(p.id, step, p.path, '', runId),
    dataGuardHook(p.id, step, cwd),
    appKillHook(step),
    cmdStartHook(step),
    await keyGuardHookAsync(p.id, step, cwd),
    browserLaunchHook(step),
    await deviceAdbHook(p.id, step),
    await burnGate.hook(p.id, step),
    await codexSpendOrLiveHook(p.path)(step as any),
    await codexPausedHook(() => codexPauseWords(p.id, runId))(step as any)
  ].map(readHookAnswer)
  const denied = reads.find((r) => r.deny)?.deny
  if (denied) return denied
  const safety = await safetyListCheck(runId, tool, input, p.path)
  if (safety && safety !== 'off' && safety !== 'no-answer' && safety.action === 'block') return `Evani.App’s safety list blocks it: ${safety.label || safety.rule || 'a step on the safety list'}.`
  return null
}

// `agy acp` in the project's folder: stdin and stdout are the protocol; its own log is dropped.
function startAcp(file: string, cwd: string): AcpProcess {
  const args = ['acp']
  if (!agyArgsAllowed(args)) throw new Error('refused: a flag Evani.App never passes')
  const project = getState().projects.find(p => p.path === cwd)
  const { exe, argv, env } = agyLaunch(file, args, { ...agyEnv(process.env), ...(project ? projectBuildEnv(project, process.env) : {}) })
  const child = spawn(exe, argv, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin?.on('error', () => {}) // it closed: its exit says why
  const decoder = new StringDecoder('utf8')
  let tail = ''
  let oversized = false
  const maxFrame = 32 * 1024 * 1024
  const overflow = () => {
    oversized = true
    tail = ''
    if (child.pid && child.exitCode === null) void killTree(child.pid)
  }
  return {
    write: (l) => void child.stdin?.write(l),
    onLine: (fn) => {
      child.stdout!.on('data', (data: Buffer) => {
        if (oversized) return
        tail += decoder.write(data)
        let end: number
        while ((end = tail.indexOf('\n')) >= 0) {
          if (end > maxFrame) return overflow()
          fn(tail.slice(0, end).replace(/\r$/, ''))
          tail = tail.slice(end + 1)
        }
        if (tail.length > maxFrame) overflow()
      })
      child.stdout!.once('end', () => {
        if (!oversized && tail) fn(tail + decoder.end())
      })
    },
    onExit: (fn) => {
      child.on('exit', (c) => fn(c))
      child.on('error', () => fn(null))
    },
    kill: () => {
      try {
        child.stdin?.end()
      } catch {
        // Already closed.
      }
      if (child.pid && child.exitCode === null) void killTree(child.pid)
    }
  }
}

// Starts one Gemini helper, or says plainly why not. Returns at once; its report comes later.
export async function runGeminiWorker(project: Project, w: GeminiStart, desk: GeminiDesk): Promise<ToolText> {
  const p = desk.liveProject(project)
  const g = p.geminiWorkers
  // Read again before every start: its limits, models and the plan's extra-credits setting (review 4 H1).
  const status = await checkGoogle()
  // Scheduled (review 4 M1): the project's scheduled turn, the caller's own run, or the request's words (a scheduled
  // message, or the request a schedule's helpers are bound to). CEO mode (M2): the project's switch, the job's own mark
  // (ceoOnForJob, fail closed when it can't be read) or the mark the brief carries on.
  const caller = w.callerRunId ? getActivity(p.id).runs.find((r) => r.id === w.callerRunId) : undefined
  const scheduled = !!scheduledTurn(p.id) || !!caller?.scheduled || isScheduledText(w.requestText)
  let unattended = true
  try {
    unattended = p.ceo?.on === true || ceoOnForJob(p.id, w.callerRunId) || !!chat.carriedPermission(p.id, w.prompt)?.ceo || !!nobodyThere(p.id)
  } catch {
    // Can't tell: refused.
  }
  const refusal = geminiStartRefusal({
    pickedByPerson: g?.on === true,
    scheduled,
    unattended,
    running: slot.running,
    phase: status.phase,
    ...(status.usage?.extraCredits ? { extraCredits: status.usage.extraCredits } : {}),
    ...(status.phase === 'limit' ? { limitWords: agyHeadline(status) } : {})
  })
  if (refusal) return text(`The Gemini helper wasn't started. ${refusal}`, true)
  const gate = await verifiedAgy(agyDeps())
  if (!gate.ok) return text(`The Gemini helper wasn't started. ${gate.status.error ?? 'Set up Google in Settings › Accounts & plan › Google first.'}`, true)
  const file = gate.file
  const runId = desk.newRunId()
  if (!slot.take(runId)) return text(`The Gemini helper wasn't started. ${GEMINI_ONE_AT_A_TIME} Another one is running now, so this one wasn't started: start it again when that one has finished.`, true)
  // From here the slot is given back on every way out (review 4 L4). Its steps are ask-first from now even if its run
  // record is lost (review 6 N7).
  markGeminiRun(runId)
  let handedOver = false
  let stopEarly: (() => void) | null = null
  try {
    const model = g?.model && status.models?.some((m) => m.id === g.model) ? g.model : undefined
    const modelWords = model ?? 'Google’s default model'
    const budget = helperBudget?.admit(p.id, { id: runId, workerModelJob: p.activeWorkerModelJob, launchedBy: w.callerRunId, submittedRequest: w.request }, 'gemini')
    if (budget && 'reason' in budget) return text(budget.reason, true)
    const started = startOwnSessionRun(
      p,
      { agentId: runId, worker: w.worker, task: w.task, prompt: w.prompt, delegationPending: true },
      { workerModelJob: p.activeWorkerModelJob, qqTaskId: p.activeQQTaskId, modelProvider: undefined, model: `Gemini ${modelWords}`, modelUserSelected: true, askFirst: { at: Date.now(), blocked: GEMINI_ASK_FIRST_WORDS } }
    )
    if (budget?.helperMeter) updateExternalRun(p.id, runId, budget)
    // The run as recorded: a schedule's or a CEO job's (its own marks, set as it was recorded) never runs on Gemini.
    let lateRefusal: string | null = null
    try {
      if (!started) lateRefusal = 'Evani.App couldn’t record the helper.'
      else if (started.scheduled || scheduledTurn(p.id) || ceoOnForJob(p.id, runId) || nobodyThere(p.id)) lateRefusal = GEMINI_UNATTENDED_WHY
    } catch {
      lateRefusal = GEMINI_UNATTENDED_WHY
    }
    if (lateRefusal) {
      endRuns(p.id, [runId], `Not started on Gemini: ${lateRefusal}`, 'failed')
      return text(`The Gemini helper wasn't started. ${lateRefusal}`, true)
    }
    confirmWorkerDelegation(p.id, runId)
    let cwd = p.path
    w.workspace?.claim(runId)
    const copy = w.workspace ? await requiredFileCopy(p, runId, 'gemini') : await fileCopyFor(p, runId, { engine: 'gemini' })
    if (copy && 'inPlace' in copy && copy.workspaceBlocked) throw Error(copy.inPlace)
    if (w.workspace && (!copy || 'inPlace' in copy)) throw Error('Evani could not acquire an isolated checkout for this task.')
    if (w.workspace && !w.workspace.current()) throw Error('The routed job was cancelled before launch.')
    if (copy && 'folder' in copy) {
      cwd = copy.folder
      updateExternalRun(p.id, runId, { routedCheckout: { folder: copy.folder, branch: copy.branch } })
    }
    log(`${w.worker} "${w.task}" starts as a Gemini helper (agy acp, ${modelWords}, ask-first) (${runId})`)

    const controller = new AbortController()
    // The person's own card for one ask: its id is this run's and this ask's alone (review 4 M4).
    const card = (tool: string, input: Record<string, unknown>, askId: string, signal = controller.signal) => {
      if (signal.aborted) return null
      const answer = chat.askChatPermission(p.id, tool, input, { agentID: runId, toolUseID: askId, signal })
      return answer ? answer.then((r) => (r.behavior === 'allow' ? ('allow' as const) : ('deny' as const))) : null
    }
    const nextAskId = geminiAskIds(runId)
    // Nobody there for real: CEO mode, away mode or Burn mode. Read at every ask and as agy starts each step (review 6 N6).
    const unattended = (): string | null => {
      try {
        return ceoOnForJob(p.id, runId) ? 'This job is in CEO mode, which never answers a Gemini helper’s steps for you, so the step was refused and the helper stopped.' : nobodyThere(p.id)
      } catch {
        return 'Evani.App couldn’t tell whether you are there, so the step was refused and the helper stopped.'
      }
    }
    const scope = await projectRuleScopeNote(cwd, w.prompt)
    if (w.workspace && !w.workspace.current()) throw Error('The routed job was cancelled before launch.')
    helperBudget?.beforeLaunch(p.id, budget?.helperMeter)
    const run = runGemini(
      {
        startAcp: () => startAcp(file, cwd),
        runHeadless: (args, onLine, signal) => runAgy(agyDeps(), file, args, GEMINI_RUN_TIMEOUT_MS, onLine, { cwd, signal }),
        confirmHeadless: async (why) => {
          if (w.workspace || (copy && 'folder' in copy)) return false
          const a = card('Gemini', { step: `${why} Run this helper in agy’s headless mode instead? There agy decides its own permissions, and Evani.App can’t check or ask about its steps.` }, nextAskId())
          return a ? (await a) === 'allow' : false
        },
        askPermission: async (ask, requestSignal) => {
          const signal = AbortSignal.any([controller.signal, requestSignal])
          const decision = await geminiStepAnswer(ask, {
            projectPath: cwd,
            guard: (tool, input, cwd) => geminiStepGuard(p, runId, tool, input, cwd),
            card: (tool, input, id) => card(tool, input, id, signal),
            unattended,
            stopRun: () => stopEarly?.(),
            nextAskId,
            onRefused: (why) => noteOwnSessionStep(p.id, runId, why)
          })
          if (signal.aborted || decision !== 'allow') return 'deny'
          const step = geminiPermissionTool(ask, cwd)
          if ('refuse' in step) return 'deny'
          const admission = readHookAnswer(await workspaceStepStart(p, {
            agent_id: runId, tool_use_id: ask.toolCallId, tool_name: step.tool, tool_input: step.input, cwd: step.cwd
          }))
          if (admission.deny) {
            noteOwnSessionStep(p.id, runId, admission.deny)
            return 'deny'
          }
          return 'allow'
        },
        onUpdate: (u) => {
          if (u.kind === 'tool' && ['completed', 'failed', 'cancelled'].includes(u.status ?? '')) {
            void workspaceStepEnd(p, { agent_id: runId, tool_use_id: u.id })
          }
          if (u.kind === 'tool' && u.title) noteOwnSessionStep(p.id, runId, u.status ? `${u.title} (${u.status})` : u.title)
          else if (u.kind === 'plan' && u.entries.length) noteOwnSessionStep(p.id, runId, u.entries.find((e) => e.status === 'in_progress')?.content ?? u.entries[0].content)
          else if (u.kind === 'note') {
            noteOwnSessionStep(p.id, runId, u.text)
            if (/credit/i.test(u.text)) chat.postNotice(p.id, u.text, 'error')
          }
        },
        unattended,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout)
      },
      { cwd, prompt: [workRules, scope, w.prompt].filter(Boolean).join('\n\n'), ...(model ? { model } : {}) }
    )
    stopEarly = () => run.stop()
    let stoppedHere = false
    addOwnSessionWorker(runId, p.id, () => {
      stoppedHere = true
      controller.abort()
      run.stop()
    })
    handedOver = true
    finishRun(p, w, desk, runId, modelWords, run, () => stoppedHere)
    return text(
      `Started ${w.worker} as a Gemini helper (${GEMINI_RUN_WORDS}, ${modelWords}; worker id ${runId}), because this project's "Helpers in this project use Gemini" switch is on. ` +
        `It shows in Threads like your other workers, and each step it asks about waits for the person's own click on its Allow card (Bypass and away answers never answer for it). Its report comes to you later as a message starting with <worker-report run_id="${runId}">; carry on meanwhile. Only one Gemini helper runs at a time.`
    )
  } catch (e) {
    log(`couldn't start ${runId}: ${(e as Error).message}`)
    // agy may already be running: stop it (review 5 I3).
    try {
      stopEarly?.()
    } catch {
      // Already gone.
    }
    try {
      endRuns(p.id, [runId], `It couldn’t start: ${(e as Error).message}`, 'failed')
    } catch {
      // Never recorded.
    }
    return text(`The Gemini helper wasn't started: ${(e as Error).message}`, true)
  } finally {
    if (!handedOver) {
      slot.release(runId)
      unmarkGeminiRun(runId)
    }
  }
}

// The end of one run: the slot back, Threads told, the report to the orchestrator.
function finishRun(p: Project, w: GeminiStart, desk: GeminiDesk, runId: string, modelWords: string, run: { done: Promise<GeminiRunResult> }, stoppedHere: () => boolean): void {
  void run.done
    .catch((e): GeminiRunResult => ({ via: 'acp', report: '', failed: (e as Error).message }))
    .then(async (r) => {
      slot.release(runId)
      removeOwnSessionWorker(runId)
      unmarkGeminiRun(runId)
      if (r.sessionId) updateExternalRun(p.id, runId, { routeNote: `Gemini session ${r.sessionId} (${r.via === 'acp' ? 'ACP' : 'headless'})` })
      const stopped = stoppedHere() || !!r.stopped
      if (r.paidRefused) chat.postNotice(p.id, 'Google’s tool asked about credits, plans or paid use during a Gemini helper; Evani.App said no without a card. Gemini helpers only use your plan’s own allowance.', 'error')
      if (stopped) endRuns(p.id, [runId], 'It was stopped.', 'stopped')
      else endRuns(p.id, [runId], r.failed || r.report.slice(0, 2000) || '', r.failed ? 'failed' : null)
      log(`${w.worker} (${runId}) Gemini run ended via ${r.via}${r.failed ? `: ${r.failed}` : ''}`)
      // Its plan's limits moved: read them again.
      void checkGoogle().catch(() => {})
      if (stopped) return
      try {
        const live = desk.liveProject(p)
        if (!chat.chatStatus(live.id).open) await chat.openChat(live)
        chat.sendMessage(
          live,
          desk.reportFor({ projectId: p.id, runId, worker: w.worker, task: w.task, accountLabel: `${GEMINI_RUN_WORDS}, ${modelWords}`, report: r.report, ...(r.failed ? { failed: r.failed } : {}), stopped: false }),
          [],
          { auto: true, ...desk.reportJob(p.id, runId), continueWorkerModelJob: true, continueQQTask: true, shown: `Report from ${w.worker} on Gemini: ${w.task}` }
        )
      } catch (e) {
        log(`couldn't hand ${runId}'s report to the orchestrator: ${(e as Error).message}`)
      }
    })
}
