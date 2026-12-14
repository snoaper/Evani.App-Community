// "Hey Evani": voice control for every project. Loaded (lazily, by App) only
// while voice is on in Settings > Voice; when it's off none of this, the
// worker or the models are loaded, and the microphone is closed.
//
// You say "Hey Evani, in Gauntlet, add a pause menu" (or press the push-to-talk
// key and talk). EVANI AI shows what she hears in a floating card, then:
//   - a plain "open Frontier", "show Git in Gauntlet": switches the window at
//     once (the local parser), nothing is sent
//   - anything else goes to the EVANI AI agent (src/main/tess.ts, "Thinking…"):
//     one Claude call that picks app actions from an allowlist
//     (src/shared/tessTools.ts). Safe ones run at once (tessActions.ts); work
//     for a project you named is shown for a few seconds (Cancel, edit, or
//     Send now) and then goes through the prompt engineer, like typing it in
//     that project's chat; work for a project you didn't name, and risky
//     actions, ask "Shall I ...?" first (yes/no by voice or a click). If a
//     name is unclear she asks back ("LastLight or Frontier?").
//   - if the agent is off, fails, takes over 10 s or isn't signed in: the
//     local parser, as before ("what's running?", work by named project, one
//     cheap Haiku call to guess the project, "Gauntlet or Frontier?").
// Commands ("Hey Evani, run the tests in Gauntlet"): one that only looks runs at
// once and she says what it showed; anything else shows a card with the exact
// command, its folder and what it does, with Run and Cancel. "Yes, run it"
// works by voice unless it's destructive or outward (then only the button).
// The full output opens from the card that follows. See src/shared/tessCommand.ts.
// When EVANI AI asks you something out loud (a question card, or a reply ending in
// "?"), she keeps listening for your answer for 8 s after she stops talking:
// no "Hey Evani" needed (src/shared/answerWindow.ts). The answer goes back to
// whoever asked: the card, EVANI AI herself as a follow-up, or the project.
// Everything heard is processed in this window; see controller.ts.

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppState, ImageAttachment, ProjectActivity } from '../../../shared/types'
import {
  CONFIDENCE_THRESHOLD,
  matchChoice,
  matchConfirm,
  matchProject,
  answersLocally,
  parseVoiceCommand,
  runningSummary,
  voiceSettings,
  whisperPrompt,
  type VoiceHistoryEntry,
  type VoiceIntent,
  type VoiceProject,
  type VoiceTab
} from '../../../shared/voice'
import { randomUUID } from '../../../shared/uuid'
import { mayOpenWakeMic, savedMicPaused, withMicPaused } from '../../../shared/micMute'
import type { EngineEvent } from '../../../shared/voiceEngine'
import { api, errorText } from '../util'
import { openChat, useChatFlags } from '../chatStore'
import { engineerPrompt } from '../promptEngineerStore'
import * as listen from './controller'
import { chime } from './sounds'
import { isSpeaking, speak, stopSpeaking, useTtsState, warmVoice } from './tts'
import { tessVoiceSettings } from '../../../shared/tts'
import {
  createAnswerWindow,
  DROP_ANSWER,
  routeAnswer,
  wantsAnswer,
  type AnswerOutcome,
  type AnswerTarget,
  type AnswerWindow,
  type AnswerWindowState
} from '../../../shared/answerWindow'
import type { TessAction, TessCommandView, TessPlan } from '../../../shared/tessTools'
import { TIER_LABEL, matchRunConfirm } from '../../../shared/tessCommand'
import { runTessAction, tessUiState, type TessActionContext, type TessActionResult } from './tessActions'
import { getStudioUi, runStudioCommand } from '../appStudioStore'
import Dictate from '../components/Dictate'
import { useImageAttach, type ImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from '../components/ImageAttach'
import '../ask.css' // the "Recommended" mark
import EvaniMascot from '../mascot/EvaniMascot'
import { setVoiceFace, useMascotState } from '../mascot/mascotStore'
import { mascotStateFor } from '../../../shared/mascot'

interface Props {
  state: AppState
  activities: Record<string, ProjectActivity>
  onStateChange: (state: AppState) => void
  onOpenSettings: () => void
}

type Via = 'word' | 'key'
type Route = NonNullable<VoiceHistoryEntry['route']>

type Phase =
  | { kind: 'idle' }
  | { kind: 'listening'; via: Via; text: string }
  | { kind: 'thinking'; via: Via; heard: string; note: string; sending?: boolean; command?: string } // sending: too late to cancel; command: running (Stop ends it)
  // action: work the EVANI AI agent picked (sent through tessActions.ts); question: asked first (project not named)
  | { kind: 'review'; via: Via; heard: string; text: string; projectId: string; route: Route; confidence?: number; deadline: number | null; action?: TessAction; question?: string }
  | { kind: 'choose'; via: Via; heard: string; text: string; choices: string[]; tries: number; note?: string }
  // A risky action from the agent: "Shall I ...?"
  | { kind: 'confirm'; via: Via; heard: string; action: TessAction }
  // The agent asked something back ("LastLight or Frontier?").
  | { kind: 'ask'; via: Via; heard: string; question: string; options: string[]; recommended?: string }
  // command: one that ran (its output opens from the card); pinned: you opened it, so it stays
  | { kind: 'done'; message: string; tone: 'ok' | 'info' | 'error'; command?: TessCommandView; pinned?: boolean }

const TAB_LABEL: Record<VoiceTab, string> = { threads: 'Threads', files: 'Files', git: 'Git', mcp: 'MCP', next: 'Next steps', viewer: 'Viewer', design: 'Design', studio: 'App Studio', browser: 'Browser' }

// An agent action done without asking, and how it went.
type Done = { action: TessAction; result?: TessActionResult; error?: string }

// Agent work that may go to another project if you pick one in the card.
const RETARGETABLE = new Set(['send_task', 'queue_message'])
// EVANI AI's question and confirmation cards: they wait for an answer.
type Card = Extract<Phase, { kind: 'review' | 'choose' | 'confirm' | 'ask' }>
const isCard = (p: Phase): p is Card => p.kind === 'review' || p.kind === 'choose' || p.kind === 'confirm' || p.kind === 'ask'
// A question on a card: her answer window listens for the reply.
const CARD: AnswerTarget = { kind: 'card' }

const orList = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`)

export default function VoiceLayer({ state, activities, onStateChange, onOpenSettings }: Props) {
  const settings = voiceSettings(state.settings)
  const listenState = listen.useListenState()
  const { running, busy } = useChatFlags()
  const [phase, setPhaseState] = useState<Phase>({ kind: 'idle' })
  // Pictures added on the review or choose card (paste, drop or +): they go with what you send.
  // An action that isn't a message (e.g. an asset review) can't take them.
  const pics = useImageAttach({
    disabled:
      phase.kind === 'review' && phase.action && !PICTURE_TOOLS.has(phase.action.tool) ? 'Pictures can’t go with this: it isn’t a message to the agent.' : undefined
  })
  useEffect(() => {
    if (phase.kind === 'idle') pics.clear()
    // Adding a picture stops the countdown, as editing does.
    else if (phase.kind === 'review' && phase.deadline && pics.images.length) setPhaseState({ ...phase, deadline: null })
  }, [phase.kind, pics.images.length]) // eslint-disable-line react-hooks/exhaustive-deps
  const [modelReady, setModelReady] = useState<boolean | null>(null)
  // Muted mic: read from the saved settings at the first render, before the voice model
  // (and so any listening) can be ready; saved again whenever it changes (micMute.ts).
  const [paused, setPausedState] = useState(() => savedMicPaused(state.settings))
  const setPaused = (next: boolean) => {
    setPausedState(next)
    latest.current.paused = next
    api
      .setSettings({ voice: withMicPaused(latest.current.settings, next) })
      .then(onStateChange)
      .catch(() => {})
  }
  const [hotkeyError, setHotkeyError] = useState('')
  const [slot, setSlot] = useState<HTMLElement | null>(null)

  // The latest of everything, for handlers that outlive a render.
  const latest = useRef({ state, activities, settings, running, busy, paused, phase })
  latest.current = { state, activities, settings, running, busy, paused, phase }
  // Bumped for every new command, so a slow answer for an old one is dropped.
  const seq = useRef(0)

  // The answer window: after a question, listen for the reply without "Hey Evani".
  const [answerState, setAnswerState] = useState<AnswerWindowState | null>(null)
  // EVANI AI's face (the mascot) everywhere follows this: speaking, listening, thinking or idle.
  const ttsSpeaking = useTtsState().speaking
  const face = mascotStateFor({ phase: phase.kind, answerOpen: answerState?.status === 'open', ttsSpeaking })
  useEffect(() => setVoiceFace(face), [face])
  useEffect(() => () => setVoiceFace('idle'), [])
  const onAnswerRef = useRef<(o: AnswerOutcome) => void>(() => {})
  const answersRef = useRef<AnswerWindow | null>(null)
  if (!answersRef.current) {
    answersRef.current = createAnswerWindow({
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
      isSpeaking,
      isDictating: listen.isDictating,
      listen: async (id, waitMs) => {
        await listen.openMic(latest.current.settings.micId)
        listen.listenForAnswer(id, waitMs)
      },
      stop: (id) => listen.stopAnswer(id),
      onChange: setAnswerState,
      onOutcome: (o) => onAnswerRef.current(o)
    })
  }
  const answers = answersRef.current
  // A card that was on screen when you said "Hey Evani": your command may be its answer.
  const parked = useRef<Card | null>(null)
  // A card already asked again ("Sorry, was that a yes or a no?"): not a third time.
  const reasked = useRef<Phase | null>(null)

  const setPhase = (next: Phase) => {
    // The question the answer window is listening for has gone: it closes, and
    // EVANI AI listens for her name again (a new command or a send sets its own).
    if (answers.state() && answers.tag() !== next) {
      answers.close()
      if (next.kind !== 'listening' && next.kind !== 'thinking') void listenFor('wake')
    }
    latest.current.phase = next
    setPhaseState(next)
  }

  const projects = (): VoiceProject[] => latest.current.state.projects.map((p) => ({ id: p.id, name: p.name, path: p.path }))
  const nameOf = (id: string) => latest.current.state.projects.find((p) => p.id === id)?.name ?? 'that project'

  // Who understood the current command, and the agent call's model, tokens and cost:
  // added to every history entry for it (Settings > Voice shows them).
  const meta = useRef<Pick<VoiceHistoryEntry, 'router' | 'agent'>>({})
  // Gated actions from the agent still to show, one at a time.
  const pending = useRef<TessAction[]>([])
  // The agent request in flight, and its actions already done as they arrived.
  const request = useRef<{ id: string; early: Map<string, Promise<void>>; done: Done[] } | null>(null)
  // When to give up waiting for the agent (later while it runs a command).
  const deadline = useRef(0)

  const log = (entry: Omit<VoiceHistoryEntry, 'id' | 'at'>) => {
    api.voiceLog({ ...meta.current, ...entry }).catch(() => {})
  }

  // EVANI AI speaks (if on) in the voice from Settings > Voice; tts.ts keeps the
  // microphone deaf meanwhile. `answer`: who asked, if it's a direct question:
  // once she has finished, she listens for the reply (the answer window).
  const say = (text: string, answer?: AnswerTarget): Promise<void> => {
    answers.close()
    const spoken = latest.current.settings.speak ? speak(text, tessVoiceSettings(latest.current.state.settings)) : Promise.resolve()
    if (answer && wantsAnswer(text, answer)) answers.ask(answer, spoken, latest.current.phase)
    return spoken
  }

  // What to listen for next: the wake phrase, a short reply, or nothing.
  const listenFor = async (mode: 'wake' | 'reply' | 'off') => {
    const { settings: s, paused: isPaused } = latest.current
    if (listen.getListenState().status !== 'ready') return
    if (mode === 'off' || (mode === 'wake' && !mayOpenWakeMic({ status: 'ready', wakeWord: s.wakeWord, paused: isPaused }))) {
      listen.setMode('off')
      listen.closeMic()
      return
    }
    try {
      await listen.openMic(s.micId)
      listen.setMode(mode)
    } catch (e) {
      setPhase({ kind: 'done', message: errorText(e), tone: 'error' })
    }
  }

  const finish = (message: string, tone: 'ok' | 'info' | 'error' = 'info', spoken?: string, command?: TessCommandView) => {
    seq.current++
    pending.current = []
    setPhase({ kind: 'done', message, tone, ...(command ? { command } : {}) })
    listenFor('wake')
    // A reply that asks you something: the answer goes back to EVANI AI as a
    // follow-up (she remembers what she asked), or is a new command if her agent is off.
    if (spoken !== undefined) void say(spoken, meta.current.router === 'agent' ? { kind: 'tess' } : { kind: 'command' })
  }

  // ---- Doing what was asked ----

  const navigate = async (projectId: string | undefined, tab: VoiceTab | undefined) => {
    const current = latest.current.state.selectedProjectId
    const target = projectId ?? current
    if (projectId && projectId !== current) {
      if (tab) localStorage.setItem('projectTab', tab) // the new project's panel opens on it
      onStateChange(await api.selectProject(projectId))
    }
    if (tab && target) setTimeout(() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId: target, tab } })), 60)
  }

  const statusText = (projectId?: string): string => {
    const { state: s, activities: a, running: r, busy: b } = latest.current
    const list = s.projects
      .filter((p) => !projectId || p.id === projectId)
      .map((p) => ({
        name: p.name,
        orchestratorBusy: b.has(p.id),
        // Threads left "working" while their orchestrator isn't running aren't really working.
        agents: r.has(p.id) ? (a[p.id]?.runs ?? []).filter((x) => !x.endedAt).map((x) => x.task) : []
      }))
    const text = runningSummary(list)
    return projectId && text.startsWith('Nothing') ? `Nothing is running in ${nameOf(projectId)}.` : text
  }

  const review = (base: { via: Via; heard: string }, projectId: string, text: string, route: Route, confidence?: number) => {
    const s = latest.current.settings
    setPhase({
      kind: 'review',
      ...base,
      text,
      projectId,
      route,
      confidence,
      deadline: s.autoSend ? Date.now() + Math.max(1, s.autoSendSeconds) * 1000 : null
    })
    if (s.autoSend) {
      listenFor('reply') // "cancel" or another project while it counts down
      return
    }
    listenFor('wake')
    void say(`For ${nameOf(projectId)}. Send it?`, CARD)
  }

  const choose = (base: { via: Via; heard: string }, text: string, ids: string[], note?: string) => {
    const all = latest.current.state.projects.map((p) => p.id)
    let choices = [...new Set(ids.filter((id) => all.includes(id)))]
    if (choices.length < 2) choices = [...new Set([...choices, ...all])].slice(0, Math.min(3, all.length))
    setPhase({ kind: 'choose', ...base, text, choices, tries: 0, note })
    listenFor('wake')
    void say(`${orList(choices.map(nameOf))}?`, CARD)
  }

  const routeWork = async (intent: Extract<VoiceIntent, { kind: 'work' }>, base: { via: Via; heard: string }) => {
    const { state: s } = latest.current
    const current = s.selectedProjectId
    if (!intent.text.trim()) return finish("I didn't hear a command.", 'info')
    // App Studio showing a design: a change said here is a design edit, never a task for the
    // orchestrator; shipping or uploading isn't guessed at without EVANI AI's plan.
    const studio = getStudioUi()
    if (studio.open && studio.design && studio.projectId && studio.projectId === current) {
      if (/\b(ship|publish|upload|release)\b/i.test(intent.text)) return finish('Say “ship it” again, or use Ship in App Studio.', 'info', 'Say ship it again, or use the Ship panel.')
      try {
        const message = await runStudioCommand(studio.projectId, { kind: 'edit', text: intent.text })
        log({ ...base, command: intent.text, projectId: studio.projectId, projectName: nameOf(studio.projectId), action: 'sent', detail: `App Studio: ${intent.text}` })
        return finish(message, 'ok', message)
      } catch (e) {
        return finish(`Couldn't change the design: ${errorText(e)}`, 'error', "Sorry, that didn't work.")
      }
    }
    if (intent.projectId) return review(base, intent.projectId, intent.text, 'named')
    if (intent.how === 'current' && current) return review(base, current, intent.text, 'current')
    if (s.projects.length === 1) return review(base, s.projects[0].id, intent.text, 'only')
    if (!s.projects.length) return finish('There are no projects yet.', 'error')
    const mine = ++seq.current
    setPhase({ kind: 'thinking', ...base, note: 'Working out which project this is for…' })
    try {
      const r = await api.voiceClassify(intent.text, current)
      if (mine !== seq.current) return
      if (r.projectId && r.confidence >= CONFIDENCE_THRESHOLD) return review(base, r.projectId, r.cleanedCommand, 'classifier', r.confidence)
      choose(base, r.cleanedCommand, [...(r.projectId ? [r.projectId] : []), ...r.alternatives, ...intent.mentioned, ...(current ? [current] : [])].slice(0, 3))
    } catch (e) {
      if (mine !== seq.current) return
      choose(base, intent.text, [...intent.mentioned, ...(current ? [current] : [])], `Couldn't ask Claude: ${errorText(e)}`)
    }
  }

  const handleCommand = async (text: string, heard: string, via: Via) => {
    seq.current++
    meta.current = { router: 'local' }
    pending.current = []
    const base = { via, heard }
    const intent = parseVoiceCommand(text, projects())
    if (intent.kind === 'empty') return finish("I didn't catch that.", 'info')
    if (intent.kind === 'cancel') {
      log({ heard, action: 'cancelled', via })
      return finish('Cancelled.', 'info')
    }
    // A plain "open Frontier", "show git" or "what's running?" needs no Claude call: answered at once.
    if (answersLocally(intent) || !latest.current.settings.agent) return localRoute(intent, base)
    return askTess(text, base)
  }

  // The local parser: navigation, and when the agent is off or can't answer.
  const localRoute = async (intent: VoiceIntent, base: { via: Via; heard: string }) => {
    const { via, heard } = base
    switch (intent.kind) {
      case 'empty':
        return finish("I didn't catch that.", 'info')
      case 'cancel':
        log({ heard, action: 'cancelled', via })
        return finish('Cancelled.', 'info')
      case 'status': {
        const summary = statusText(intent.projectId)
        log({ heard, action: 'status', via, projectId: intent.projectId, projectName: intent.projectId ? nameOf(intent.projectId) : undefined, detail: summary })
        return finish(summary, 'info', summary)
      }
      case 'navigate': {
        await navigate(intent.projectId, intent.tab)
        const where = [intent.projectId ? nameOf(intent.projectId) : '', intent.tab ? TAB_LABEL[intent.tab] : ''].filter(Boolean).join(' › ')
        log({ heard, action: 'navigated', via, projectId: intent.projectId, projectName: intent.projectId ? nameOf(intent.projectId) : undefined, detail: where })
        if (latest.current.settings.chime) chime('done')
        return finish(`Opened ${where || 'it'}.`, 'ok')
      }
      case 'not-found': {
        const message = `There's no project called “${intent.name}”.`
        log({ heard, action: 'unclear', via, detail: message })
        return finish(message, 'error', message)
      }
      case 'work':
        return routeWork(intent, base)
    }
  }

  // ---- The EVANI AI agent ----

  const actionContext = (): TessActionContext => ({
    state: () => latest.current.state,
    onStateChange,
    busyMode: latest.current.settings.busyMode,
    pauseListening: () => setPaused(true),
    setSpeak: async (on) => {
      latest.current.settings = { ...latest.current.settings, speak: on }
      onStateChange(await api.setSettings({ voice: { ...latest.current.settings, speak: on } }))
    }
  })

  // An action that needs no confirmation (showing things, small undoable changes).
  const runNow = async (a: TessAction, done: Done[]): Promise<void> => {
    try {
      done.push({ action: a, result: await runTessAction(a, actionContext()) })
    } catch (e) {
      done.push({ action: a, error: errorText(e) })
    }
  }
  const runNowRef = useRef(runNow)
  runNowRef.current = runNow

  const askTess = async (text: string, base: { via: Via; heard: string }, followUp = false) => {
    const mine = ++seq.current
    const req = { id: randomUUID(), early: new Map<string, Promise<void>>(), done: [] as Done[] }
    request.current = req
    pending.current = []
    meta.current = { router: 'agent' }
    setPhase({ kind: 'thinking', ...base, note: 'Thinking…' })
    const started = performance.now()
    const s = latest.current
    let plan: TessPlan
    // 14 s, unless the agent says it's running a command (then until that's done).
    deadline.current = Date.now() + 14_000
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      plan = await Promise.race([
        api.voiceAgent({
          requestId: req.id,
          utterance: text,
          followUp,
          ui: tessUiState(s.state, s.paused ? 'paused' : s.settings.wakeWord ? 'wake' : 'push-to-talk', s.settings.speak)
        }),
        new Promise<TessPlan>((resolve) => {
          const check = () => {
            const left = deadline.current - Date.now()
            if (left <= 0) resolve({ ok: false, reason: 'timeout', error: 'No answer in time.' })
            else timer = setTimeout(check, left)
          }
          timer = setTimeout(check, 14_000)
        })
      ])
    } catch (e) {
      plan = { ok: false, reason: 'failed', error: errorText(e) }
    } finally {
      clearTimeout(timer)
    }
    if (mine !== seq.current) return
    const latencyMs = Math.round(performance.now() - started)
    if (!plan.ok) {
      // No sign-in, too slow, or an error: the local parser takes over.
      request.current = null
      meta.current = { router: 'fallback' }
      console.warn(`[voice] EVANI AI agent ${plan.reason} after ${latencyMs} ms: ${plan.error}`)
      if (followUp) {
        const why = plan.reason === 'login' ? 'Claude isn’t signed in' : plan.reason === 'timeout' ? 'it took too long' : plan.error
        return finish(`Sorry, I couldn't work that out (${why}).`, 'error', 'Sorry, I lost that.')
      }
      return localRoute(parseVoiceCommand(text, projects()), base)
    }
    const c = plan.call
    meta.current = {
      router: 'agent',
      agent: {
        model: c.model,
        effort: c.effort,
        latencyMs,
        inputTokens: c.inputTokens,
        cacheReadTokens: c.cacheReadTokens,
        cacheWriteTokens: c.cacheWriteTokens,
        outputTokens: c.outputTokens,
        costUsd: c.costUsd,
        tools: c.tools,
        models: c.models
      }
    }
    // Actions done as they arrived; then the rest of the ones that need no confirmation.
    await Promise.all(req.early.values())
    request.current = null
    for (const a of plan.actions) if (a.gate === 'run' && !req.early.has(a.id)) await runNow(a, req.done)
    if (mine !== seq.current) return
    for (const d of req.done) {
      const a = d.action
      const where = { projectId: a.projectId, projectName: a.projectName }
      if (d.result) log({ ...base, ...where, command: text, action: d.result.action, detail: a.summary })
      else log({ ...base, ...where, command: text, action: 'failed', detail: `${a.summary}: ${d.error}` })
    }
    const failed = req.done.filter((d) => d.error).map((d) => `Couldn't ${d.action.summary[0].toLowerCase()}${d.action.summary.slice(1)}: ${d.error}`)

    if (plan.clarify) {
      log({ ...base, command: text, action: 'asked', detail: plan.clarify.question })
      setPhase({ kind: 'ask', ...base, question: plan.clarify.question, options: plan.clarify.options, recommended: plan.clarify.recommended })
      listenFor('wake')
      void say(plan.clarify.question, CARD)
      return
    }
    const reply = plan.reply || req.done.map((d) => d.result?.message ?? '').join(' ').trim()
    pending.current = plan.actions.filter((a) => a.gate !== 'run')
    if (pending.current.length) return proceed(reply, 'ok', reply, base)
    if (failed.length) return finish(failed.join(' '), 'error', "Sorry, that didn't work.")
    if (!req.done.length) {
      log({ ...base, command: text, action: 'answered', detail: reply })
      return finish(reply || "Sorry, I didn't get that.", 'info', reply || "Sorry, I didn't get that.")
    }
    if (latest.current.settings.chime) chime('done')
    // Showing something speaks only the chime; anything else is said.
    const onlyViews = req.done.every((d) => d.result?.action === 'navigated')
    // A command she ran: its output opens from the card.
    const ran = req.done.find((d) => d.result?.command)?.result
    finish(reply || 'Done.', ran?.action === 'failed' ? 'error' : 'ok', onlyViews ? undefined : reply || 'Done.', ran?.command)
  }

  // The next action waiting for "send" or "yes", or finish with this message.
  const proceed = (message: string, tone: 'ok' | 'info' | 'error', spoken: string | undefined, base: { via: Via; heard: string }, command?: TessCommandView) => {
    const next = pending.current.shift()
    if (!next) return finish(message, tone, spoken, command)
    seq.current++
    if (next.tool === 'run_command' && next.command) {
      // A command to approve: Run / Cancel. Only ones you may confirm by voice open the answer window.
      setPhase({ kind: 'confirm', ...base, action: next })
      listenFor('wake')
      void say(next.question ?? 'Shall I run it?', next.command.voiceOk ? CARD : undefined)
      return
    }
    if (next.risk === 'work' && next.projectId) {
      const s = latest.current.settings
      const ask = next.gate === 'confirm'
      setPhase({
        kind: 'review',
        ...base,
        text: String(next.args.task ?? next.args.text ?? next.summary),
        projectId: next.projectId,
        route: ask ? 'agent' : 'named',
        action: next,
        question: ask ? next.question : undefined,
        deadline: !ask && s.autoSend ? Date.now() + Math.max(1, s.autoSendSeconds) * 1000 : null
      })
      if (ask || !s.autoSend) {
        listenFor('wake')
        void say(ask ? (next.question ?? 'Send it?') : `For ${next.projectName}. Send it?`, CARD)
      } else {
        listenFor('reply') // "cancel" or another project while it counts down
        if (spoken) void say(spoken)
      }
      return
    }
    setPhase({ kind: 'confirm', ...base, action: next })
    listenFor('wake')
    void say(next.question ?? 'Shall I?', CARD)
  }

  // A gated action, once you said yes (or the countdown ran out).
  // `images`: pictures from the review card (sendNow).
  const doGated = async (a: TessAction, base: { via: Via; heard: string }, images?: ImageAttachment[]) => {
    const mine = ++seq.current
    const running = a.tool === 'run_command' ? a.command?.command : undefined
    setPhase({
      kind: 'thinking',
      ...base,
      note: running ? `Running it in ${a.projectName ?? 'the project'}…` : a.risk === 'work' ? `Sending to ${a.projectName ?? 'the project'}…` : 'On it…',
      sending: true,
      ...(running ? { command: running } : {})
    })
    listen.setMode('off')
    const command = String(a.args.task ?? a.args.text ?? a.args.command ?? a.summary)
    const where = { projectId: a.projectId, projectName: a.projectName, route: (a.named ? 'named' : 'agent') as Route }
    try {
      const r = await runTessAction(a, { ...actionContext(), ...(images?.length ? { images } : {}) })
      if (images?.length && r.action !== 'failed') pics.clear()
      if (mine !== seq.current) return
      if (latest.current.settings.chime) chime(r.action === 'failed' ? 'cancel' : 'done')
      const exit = r.command?.result ? ` (exit code ${r.command.result.exitCode ?? 'none'})` : ''
      log({ ...base, ...where, command, action: r.action, detail: `${a.summary}${exit}` })
      proceed(r.message, r.action === 'failed' ? 'error' : 'ok', r.message, base, r.command)
    } catch (e) {
      log({ ...base, ...where, command, action: 'failed', detail: `${a.summary}: ${errorText(e)}` })
      finish(`Couldn't do that: ${errorText(e)}`, 'error', "Sorry, that didn't work.")
    }
  }

  const answerConfirm = (yes: boolean) => {
    const p = latest.current.phase
    if (p.kind !== 'confirm') return
    const base = { via: p.via, heard: p.heard }
    if (yes) return void doGated(p.action, base)
    log({ ...base, projectId: p.action.projectId, projectName: p.action.projectName, action: 'declined', detail: p.action.summary })
    if (latest.current.settings.chime) chime('cancel')
    proceed('Okay, I won’t.', 'info', 'Okay.', base)
  }

  // An answer to EVANI AI's question (said, or a button): back to the agent with it.
  const answerAsk = (answer: string) => {
    const p = latest.current.phase
    if (p.kind !== 'ask' || !answer.trim()) return
    void askTess(answer.trim(), { via: p.via, heard: answer.trim() }, true)
  }

  const send = async (projectId: string, text: string, heard: string, via: Via, route: Route, confidence?: number) => {
    const mine = ++seq.current
    const name = nameOf(projectId)
    setPhase({ kind: 'thinking', via, heard, note: `Sending to ${name}…`, sending: true })
    listen.setMode('off')
    try {
      if (projectId !== latest.current.state.selectedProjectId) onStateChange(await api.selectProject(projectId))
      await openChat(projectId)
      // Like typing it into that project's chat: the prompt engineer may turn
      // it into a brief to confirm; otherwise it's sent (or queued if Claude is busy).
      const outcome = await engineerPrompt(projectId, text, 'voice', pics.payload(), latest.current.settings.busyMode)
      pics.clear()
      if (mine !== seq.current) return
      const entry = { heard, command: text, projectId, projectName: name, via, route, confidence }
      if (latest.current.settings.chime) chime('done')
      if (outcome.action === 'card') {
        log({ ...entry, action: 'brief' })
        finish(`I've drafted a brief for ${name}. Check it on screen.`, 'ok', `I've drafted a brief for ${name}. Check it on screen.`)
      } else {
        const queued = outcome.queue.chat.some((m) => m.text === text)
        log({ ...entry, action: queued ? 'queued' : 'sent' })
        const message = queued ? `Queued for ${name}.` : `Sent to ${name}.`
        finish(message, 'ok', message)
      }
    } catch (e) {
      log({ heard, command: text, projectId, projectName: name, via, route, action: 'failed', detail: errorText(e) })
      finish(`Couldn't send to ${name}: ${errorText(e)}`, 'error', `Sorry, that didn't go to ${name}.`)
    }
  }

  const cancel = () => {
    const p = latest.current.phase
    if (p.kind === 'listening') return listen.cancelCommand()
    // A command is running: Stop ends it. Run from the card, its result card follows.
    if (p.kind === 'thinking' && p.command) {
      void api.voiceCommandStop().catch(() => {})
      if (p.sending) return
    }
    // Esc while she waits for the answer to a spoken reply: stop listening for it.
    if ((p.kind === 'done' || p.kind === 'idle') && answers.state()) {
      answers.close()
      return void listenFor('wake')
    }
    if (p.kind === 'thinking' && p.sending) return
    if (p.kind === 'review' || p.kind === 'choose' || p.kind === 'thinking' || p.kind === 'confirm' || p.kind === 'ask') {
      log({ heard: p.heard, command: 'text' in p ? p.text : 'action' in p ? p.action.summary : undefined, action: 'cancelled', via: p.via })
      if (latest.current.settings.chime) chime('cancel')
      return finish('Cancelled.', 'info')
    }
    seq.current++
    setPhase({ kind: 'idle' })
  }

  const sendNow = () => {
    const p = latest.current.phase
    if (p.kind !== 'review' || !p.text.trim()) return
    if (pics.adding) return
    if (p.action) return void doGated(editedAction(p.action, p.text.trim(), p.projectId), { via: p.via, heard: p.heard }, PICTURE_TOOLS.has(p.action.tool) ? pics.payload() : undefined)
    void send(p.projectId, p.text.trim(), p.heard, p.via, p.route, p.confidence)
  }

  // Work from the agent with your edits (and another project, if you picked one).
  const editedAction = (a: TessAction, text: string, projectId: string): TessAction => {
    const args = { ...a.args }
    if (a.tool === 'send_task') args.task = text
    else if (a.tool === 'queue_message' || a.tool === 'steer_thread' || a.tool === 'apply_design_edit') args.text = text
    if (!RETARGETABLE.has(a.tool) || projectId === a.projectId) return { ...a, args }
    return { ...a, args: { ...args, projectId }, projectId, projectName: nameOf(projectId) }
  }

  const pick = (projectId: string) => {
    const p = latest.current.phase
    if (p.kind !== 'choose') return
    if (latest.current.settings.autoSend && p.text.trim()) void send(projectId, p.text.trim(), p.heard, p.via, 'chosen')
    else review({ via: p.via, heard: p.heard }, projectId, p.text, 'chosen')
  }

  // ---- Answers to EVANI AI's questions ----

  const choiceProjects = (ids: string[]) =>
    ids.map((id) => ({ id, name: nameOf(id), path: latest.current.state.projects.find((x) => x.id === id)?.path ?? '' }))

  // Is this clearly an answer to the card (said after "Hey Evani")? Otherwise it's a new command.
  const cardTakes = (p: Card, text: string): boolean =>
    p.kind === 'ask' ||
    (p.kind === 'choose'
      ? matchChoice(text, choiceProjects(p.choices)) !== null
      : p.kind === 'confirm' && p.action.command
        ? matchRunConfirm(text) !== 'unclear'
        : matchConfirm(text) !== null)

  // An answer to the card on screen: said in the answer window ('window'),
  // after "Hey Evani" ('wake': only clear answers, see cardTakes) or while a
  // review counts down ('reply'). False if it wasn't taken as one.
  const answerCard = (p: Phase, text: string, how: 'window' | 'wake' | 'reply'): boolean => {
    // Not understood: in the window, she asks once more; then it's back to "Hey Evani".
    const unclear = (again: string) => {
      if (how !== 'window') return
      if (reasked.current === p) return void listenFor('wake')
      reasked.current = p
      void say(again, CARD)
    }
    switch (p.kind) {
      case 'choose': {
        const choice = matchChoice(text, choiceProjects(p.choices))
        if (choice === 'cancel') {
          cancel()
          return true
        }
        if (typeof choice === 'number') {
          pick(p.choices[choice])
          return true
        }
        if (how === 'wake') return false
        setPhase({ ...p, tries: p.tries + 1 })
        if (p.tries < 1) void say(`Sorry. ${orList(p.choices.map(nameOf))}?`, CARD)
        else if (how === 'window') void listenFor('wake')
        return true
      }
      case 'review': {
        const answer = matchConfirm(text)
        if (answer === 'send') {
          sendNow()
          return true
        }
        if (answer === 'cancel') {
          cancel()
          return true
        }
        if (how === 'wake') return false
        // A project name: send it there instead (and wait for you to confirm).
        const m = matchProject(text, projects())
        if (m && m.project.id !== p.projectId) {
          setPhase({ ...p, projectId: m.project.id, route: 'chosen', deadline: null })
          void say(`${m.project.name}. Say send when you're ready.`, CARD)
          return true
        }
        unclear(p.question ? 'Sorry, was that a yes or a no?' : 'Sorry. Send it?')
        return true
      }
      case 'confirm': {
        if (p.action.command) {
          // A command: "yes, run it" runs it (not a bare "yes"); dangerous ones only by the button.
          const run = matchRunConfirm(text)
          if (run === 'cancel') {
            answerConfirm(false)
            return true
          }
          if (run === 'run') {
            if (p.action.command.voiceOk) answerConfirm(true)
            else void say('For this one, please click Run on the screen if you’re sure.')
            return true
          }
          if (how === 'wake') return false
          unclear('Say “run it” to run it, or “cancel”.')
          return true
        }
        const answer = matchConfirm(text)
        if (answer) {
          answerConfirm(answer === 'send')
          return true
        }
        if (how === 'wake') return false
        unclear('Sorry, was that a yes or a no?')
        return true
      }
      case 'ask':
        if (DROP_ANSWER.test(text)) cancel()
        else answerAsk(text)
        return true
      default:
        return false
    }
  }

  // How an answer window ended (see src/shared/answerWindow.ts).
  const onAnswer = (o: AnswerOutcome) => {
    const p = latest.current.phase
    const s = latest.current.settings
    if (o.kind === 'preempted') {
      // Dictation took the microphone: EVANI AI's own listening resumes when it ends.
      // Push-to-talk or "Hey Evani" started a command; EVANI AI talking again asks anew.
      if (o.by === 'dictation') void listenFor('wake')
      return
    }
    if (o.tag !== p) return void listenFor('wake') // the question has gone meanwhile
    switch (o.kind) {
      case 'answer': {
        const r = routeAnswer(o.target, o.text)
        const base = { via: 'word' as Via, heard: o.text }
        switch (r.to) {
          case 'card':
            if (!answerCard(p, r.text, 'window')) void listenFor('wake')
            return
          case 'drop':
            if (s.chime) chime('cancel')
            return void listenFor('wake')
          case 'tess':
            return void askTess(r.text, base, true)
          case 'project':
            return void send(r.projectId, r.text, r.text, 'word', 'answer')
          case 'command':
            return void handleCommand(r.text, r.text, 'word')
        }
        return
      }
      case 'cancel':
        // "Cancel" or "never mind": a card is dropped; a spoken reply just stops listening.
        if (isCard(p)) return cancel()
        if (s.chime) chime('cancel')
        return void listenFor('wake')
      case 'timeout':
        // Nothing said: quietly back to listening for "Hey Evani" (a card stays, to click or answer later).
        return void listenFor('wake')
    }
  }
  onAnswerRef.current = onAnswer

  // ---- What the listening loop heard ----

  const onEngine = (e: EngineEvent) => {
    answers.onEngine(e) // the answer window first: it may end here
    const p = latest.current.phase
    const s = latest.current.settings
    switch (e.type) {
      case 'wake':
        seq.current++
        // A card on screen: what you say next may be its answer (see 'command').
        parked.current = isCard(p) ? p : p.kind === 'listening' || p.kind === 'thinking' ? parked.current : null
        stopSpeaking() // a new command (e.g. push-to-talk while she's talking): she stops
        setPhase({ kind: 'listening', via: e.via, text: e.rest })
        if (s.chime) chime('wake')
        if (e.via === 'word' && !e.rest) void say('Yes?')
        return
      case 'capture':
        if (p.kind === 'listening') setPhase({ ...p, text: e.text })
        return
      case 'finishing':
        if (p.kind === 'listening') setPhase({ kind: 'thinking', via: p.via, heard: p.text, note: 'Got it…' })
        return
      case 'command': {
        const via: Via = p.kind === 'listening' || p.kind === 'thinking' ? p.via : 'word'
        const card = parked.current
        parked.current = null
        // "Hey Evani, yes" with EVANI AI's question still on screen: that's the answer.
        if (card && cardTakes(card, e.text)) {
          setPhase(card)
          answerCard(card, e.text, 'wake')
          return
        }
        void handleCommand(e.text, e.heard, via)
        return
      }
      case 'cancelled': {
        if (e.answer !== undefined) return // an answer window's (handled above)
        const via: Via = p.kind === 'listening' || p.kind === 'thinking' ? p.via : 'word'
        const card = parked.current
        parked.current = null
        if (card) {
          // Back to the question that was on screen; "cancel" drops it.
          setPhase(card)
          if (e.why === 'word') return cancel()
          return void listenFor('wake')
        }
        if (e.heard) log({ heard: e.heard, action: 'cancelled', via })
        if (s.chime && (e.why !== 'timeout' || e.heard)) chime('cancel')
        return finish(e.why === 'timeout' || e.why === 'empty' ? "I didn't hear a command." : 'Cancelled.', 'info')
      }
      case 'answer':
        return // the answer window's (handled above)
      case 'reply':
        if (isCard(p)) answerCard(p, e.text, 'reply')
        return
      case 'error':
        console.warn('[voice]', e.message)
        return
    }
  }
  const onEngineRef = useRef(onEngine)
  onEngineRef.current = onEngine

  // The agent is running a command: say so, and wait for it.
  useEffect(
    () =>
      api.onVoiceAgentProgress((requestId, progress) => {
        const req = request.current
        if (!req || req.id !== requestId) return
        deadline.current = Date.now() + progress.holdMs + 14_000
        const p = latest.current.phase
        if (p.kind === 'thinking') setPhase({ ...p, note: progress.note, ...(progress.command ? { command: progress.command } : {}) })
      }),
    []
  )

  useEffect(
    () =>
      api.onVoiceAgentAction((requestId, action) => {
        const req = request.current
        if (!req || req.id !== requestId || action.gate !== 'run' || req.early.has(action.id)) return
        req.early.set(action.id, runNowRef.current(action, req.done))
      }),
    []
  )

  // ---- Setup and teardown ----

  // The model on disk? (It may finish downloading while voice is on.)
  useEffect(() => {
    let alive = true
    api.voiceModels().then((m) => alive && setModelReady(!!m[settings.model]?.ready)).catch(() => alive && setModelReady(false))
    const off = api.onVoiceModelStatus((status) => {
      if (status.model === latest.current.settings.model) setModelReady(status.ready)
    })
    return () => {
      alive = false
      off()
    }
  }, [settings.model])

  // Load the worker and models (usually already warm: src/shared/speechModelLife.ts keeps them
  // for the whole app session); EVANI AI stops listening when voice is turned off.
  useEffect(() => {
    if (!modelReady) return
    listen.onEngineEvent((e) => onEngineRef.current(e))
    // Once it's ready, the effect below opens the microphone (if listening for "Hey Evani").
    listen.start(settings.model, whisperPrompt(latest.current.state.projects.map((p) => p.name))).catch(() => {})
    return () => {
      listen.stop()
      api.voiceIndicator('off').catch(() => {})
    }
  }, [modelReady, settings.model])

  // EVANI AI's voice: load it ahead of time, so her first "Yes?" is quick; she
  // stops talking when voice control is turned off.
  const tessVoice = tessVoiceSettings(state.settings)
  useEffect(() => {
    if (!settings.speak) return
    warmVoice(tessVoice)
    return () => warmVoice(null)
  }, [settings.speak, tessVoice.voice, tessVoice.speed])
  useEffect(() => () => stopSpeaking(), [])
  useEffect(() => () => answers.dispose(), [])

  // A question from a project's conversation, read out by EVANI AI elsewhere in the
  // app: window.dispatchEvent(new CustomEvent('vibedeck:tess-ask', { detail:
  // { projectId, text } })). If it's a direct question, the answer you give
  // goes to that project's chat (through the prompt engineer, or queued while it's busy).
  useEffect(() => {
    const onAsk = (e: Event) => {
      const d = (e as CustomEvent<{ projectId?: string; text?: string }>).detail
      const p = latest.current.phase
      if (!d?.projectId || !d.text?.trim() || (p.kind !== 'idle' && p.kind !== 'done')) return // mid-command: not now
      seq.current++
      setPhase({ kind: 'done', message: d.text.trim(), tone: 'info' })
      void say(d.text.trim(), { kind: 'project', projectId: d.projectId })
    }
    window.addEventListener('vibedeck:tess-ask', onAsk)
    return () => window.removeEventListener('vibedeck:tess-ask', onAsk)
  }, [])

  // Wake word on/off, paused, or another microphone.
  useEffect(() => {
    const p = latest.current.phase
    if (listenState.status !== 'ready' || p.kind === 'listening' || isCard(p) || answers.state()) return
    listen.closeMic()
    listenFor('wake')
  }, [settings.wakeWord, settings.micId, paused, listenState.status])

  // Project names help the speech model spell them.
  const names = state.projects.map((p) => p.name).join('\n')
  useEffect(() => {
    if (listenState.status === 'ready') listen.setPrompt(whisperPrompt(names.split('\n').filter(Boolean)))
  }, [names, listenState.status])

  // Push-to-talk.
  useEffect(() => {
    let alive = true
    api
      .voiceSetHotkey(settings.hotkey)
      .then((r) => alive && setHotkeyError(r.error ?? ''))
      .catch(() => {})
    return () => {
      alive = false
      api.voiceSetHotkey('').catch(() => {})
    }
  }, [settings.hotkey])

  const pushToTalk = async () => {
    if (listen.isDictating()) return // the microphone is dictating into a message box
    const p = latest.current.phase
    if (p.kind === 'review') return sendNow()
    if (p.kind === 'listening') return listen.finishCommand()
    if (p.kind === 'choose' || p.kind === 'confirm' || p.kind === 'ask') {
      // Push-to-talk on EVANI AI's question: listen for the answer now (mid-answer: that's it, done).
      const w = answers.state()
      if (w?.status === 'open') return void (w.hearing && listen.finishCommand())
      if (w?.status === 'waiting') return stopSpeaking() // she stops asking; the window opens
      if (listen.getListenState().status === 'ready') answers.ask(CARD, Promise.resolve(), p)
      return
    }
    if (p.kind === 'thinking') return
    // Anything else, also while she waits for the answer to a spoken reply: a
    // command of its own (or, mid-answer, the end of the answer: voiceEngine.ts).
    if (listen.getListenState().status !== 'ready') {
      if (!modelReady) onOpenSettings()
      return
    }
    try {
      await listen.openMic(latest.current.settings.micId)
      listen.toggleCommand()
    } catch (e) {
      setPhase({ kind: 'done', message: errorText(e), tone: 'error' })
    }
  }
  const pushToTalkRef = useRef(pushToTalk)
  pushToTalkRef.current = pushToTalk
  useEffect(() => api.onVoicePushToTalk(() => pushToTalkRef.current()), [])

  // Mid-command, the message boxes' dictation button waits (see micArbiter.ts).
  const busyWithCommand =
    phase.kind === 'listening' || phase.kind === 'thinking' || phase.kind === 'review' || phase.kind === 'choose' || phase.kind === 'confirm' || phase.kind === 'ask'
  useEffect(() => listen.setTessBusy(busyWithCommand), [busyWithCommand])
  useEffect(() => () => listen.setTessBusy(false), [])

  // Taskbar hint while the microphone is live (listening to you: a command, or your answer).
  const answering = answerState?.status === 'open'
  const awake = phase.kind === 'listening' || answering
  useEffect(() => {
    api.voiceIndicator(!listenState.micLive ? 'off' : awake ? 'awake' : 'live').catch(() => {})
  }, [listenState.micLive, awake])

  // Messages fade after a moment (not while she waits for an answer to one);
  // the review sends itself when its time is up.
  useEffect(() => {
    if (phase.kind === 'done') {
      if (answerState || phase.pinned) return
      // Time to read it (and, after a command, to open its output: then it stays until closed).
      const ms = (phase.tone === 'error' ? 6000 : 3500) + phase.message.length * 40 + (phase.command ? 20_000 : 0)
      const timer = setTimeout(() => latest.current.phase === phase && setPhase({ kind: 'idle' }), ms)
      return () => clearTimeout(timer)
    }
    if (phase.kind === 'review' && phase.deadline) {
      const timer = setTimeout(sendNow, Math.max(0, phase.deadline - Date.now()))
      return () => clearTimeout(timer)
    }
  }, [phase, !!answerState])

  // Esc cancels (and stops listening for an answer).
  const escapable = (phase.kind !== 'idle' && phase.kind !== 'done') || !!answerState
  useEffect(() => {
    if (!escapable) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cancel()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase.kind, escapable])

  // The sidebar's slot for the microphone button.
  useEffect(() => setSlot(document.getElementById('voice-slot')), [])

  // ---- What you see ----

  const shortcut = settings.hotkey ? ` Push-to-talk: ${settings.hotkey}.` : ''
  let micClass = 'voice-mic'
  let micTitle = ''
  if (modelReady === false) {
    micClass += ' warn'
    micTitle = 'Local speech setup is not ready yet. Click for progress or retry in Settings › Voice.'
  } else if (listenState.status === 'error') {
    micClass += ' warn'
    micTitle = `Voice stopped: ${listenState.error}`
  } else if (listenState.status !== 'ready') {
    micClass += ' loading'
    micTitle = listenState.loadingText ?? 'Loading the voice model…'
  } else if (answering) {
    micClass += ' awake answering'
    micTitle = answerState?.hearing ? 'EVANI AI is listening to your answer.' : 'Listening for your answer… Just answer: no need to say “Hey Evani”.'
  } else if (awake) {
    micClass += ' awake'
    micTitle = 'EVANI AI is listening to you.'
  } else if (listenState.micLive) {
    micClass += ' live'
    micTitle = `Microphone on: listening for “Hey Evani”. Audio stays on this computer. Click to pause.${shortcut}`
  } else {
    micTitle = paused
      ? `Paused: the microphone is off. Click to listen for “Hey Evani” again.${shortcut}`
      : `The microphone is off until you press push-to-talk${settings.hotkey ? ` (${settings.hotkey})` : ''}. Click to talk.`
  }
  if (listenState.micError) micTitle += ` ${listenState.micError}`
  if (hotkeyError) micTitle += ` Push-to-talk: ${hotkeyError}`

  const onMicClick = () => {
    if (modelReady === false || listenState.status === 'error') return onOpenSettings()
    if (listenState.status !== 'ready') return
    if (settings.wakeWord && (listenState.micLive || paused)) setPaused(!paused)
    else void pushToTalk()
  }

  const mic = (
    <button className={micClass} title={micTitle} onClick={onMicClick} aria-label="Voice (Hey Evani)">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" fill="currentColor" />
        <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" />
      </svg>
      {paused && settings.wakeWord && !answering && <span className="voice-mic-off" />}
      {answering && !answerState.hearing && <AnswerRing key={answerState.id} answer={answerState} className="voice-mic-ring" />}
    </button>
  )

  return (
    <>
      {slot && createPortal(mic, slot)}
      {phase.kind !== 'idle' && (
        <TessCard
          phase={phase}
          answer={answerState}
          wakeWord={settings.wakeWord && !paused}
          level={listenState.level}
          speaking={listenState.speaking}
          state={state}
          autoSeconds={settings.autoSendSeconds}
          onCancel={cancel}
          onDone={() => listen.finishCommand()}
          onSend={sendNow}
          onPick={pick}
          pics={pics}
          onEdit={(text) => {
            const p = latest.current.phase
            if (p.kind === 'review') setPhase({ ...p, text, deadline: null })
            else if (p.kind === 'choose') setPhase({ ...p, text })
          }}
          onRetarget={(projectId) => {
            const p = latest.current.phase
            if (p.kind === 'review') setPhase({ ...p, projectId, route: 'chosen', deadline: null })
          }}
          onClose={() => setPhase({ kind: 'idle' })}
          onConfirm={answerConfirm}
          onAnswer={answerAsk}
          onPin={() => {
            const p = latest.current.phase
            if (p.kind === 'done' && !p.pinned) setPhase({ ...p, pinned: true })
          }}
        />
      )}
    </>
  )
}

// ---- The floating card ----

interface CardProps {
  phase: Exclude<Phase, { kind: 'idle' }>
  answer: AnswerWindowState | null // EVANI AI listening for the answer to her question
  wakeWord: boolean // listening for "Hey Evani" (else push-to-talk only)
  level: number
  speaking: boolean
  state: AppState
  autoSeconds: number
  onCancel: () => void
  onDone: () => void
  onSend: () => void
  onPick: (projectId: string) => void
  onEdit: (text: string) => void
  onRetarget: (projectId: string) => void
  onClose: () => void
  onConfirm: (yes: boolean) => void
  onAnswer: (answer: string) => void
  onPin: () => void
  pics: ImageAttach
}

const ROUTE_NOTE: Record<Route, string> = {
  named: 'you named it',
  current: 'the open project',
  only: 'your only project',
  classifier: 'best guess',
  chosen: 'you picked it',
  agent: 'EVANI AI’s pick: check it',
  answer: 'it asked'
}

// The answer window's countdown: a ring that empties over the 8 s.
function AnswerRing({ answer, className }: { answer: AnswerWindowState; className: string }) {
  return (
    <svg className={className} viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="8" pathLength={100} style={{ animationDuration: `${Math.max(0, answer.deadline - Date.now())}ms` }} />
    </svg>
  )
}

// ---- Commands on the card ----

// The command itself, exactly as it will run, with where and how.
function CommandBlock({ view }: { view: TessCommandView }) {
  return (
    <>
      <pre className="tess-cmd" title="Exactly what will run">
        {view.command}
      </pre>
      <div className="muted small">
        In {view.folderName} <span className="tess-cmd-folder">({view.folder})</span>, with {view.shell === 'cmd' ? 'cmd' : 'PowerShell'}; stopped after {view.timeoutSec} s.
      </div>
    </>
  )
}

function CommandConfirm({ view, heard, later, onConfirm }: { view: TessCommandView; heard: string; later: string; onConfirm: (yes: boolean) => void }) {
  const danger = view.tier === 'danger'
  return (
    <>
      <div className="tess-transcript">{view.explain || 'EVANI AI wants to run a command.'}</div>
      <CommandBlock view={view} />
      {view.reasons.length > 0 && (
        <div className={`tess-cmd-why ${view.tier}`}>
          <strong>{TIER_LABEL[view.tier]}:</strong> it {view.reasons.join('; it ')}.
        </div>
      )}
      {view.override && (
        <div className="tess-cmd-why danger">
          <strong>Normally never run:</strong> {view.override.join(' ')} You asked for it yourself, so it’s your call.
        </div>
      )}
      {danger && <div className="tess-cmd-warn">This may not be undoable. EVANI AI can’t take a spoken “yes” for this one: click Run only if you’re sure.</div>}
      {view.sensitive && <div className="muted small">Its output stays on this computer: it isn’t sent to Claude.</div>}
      <div className="muted small">You said: {heard}</div>
      <div className="row end">
        <span className="muted small">{view.voiceOk ? `Say “run it” or “cancel”${later}.` : 'Click Run, or Cancel.'}</span>
        <span className="spacer" />
        <button onClick={() => onConfirm(false)}>Cancel</button>
        <button className={danger ? 'danger' : 'primary'} onClick={() => onConfirm(true)}>
          Run
        </button>
      </div>
    </>
  )
}

// After it ran: how it ended, and the full output (opening it keeps the card up).
function CommandOutput({ view, onOpen }: { view: TessCommandView; onOpen: () => void }) {
  const r = view.result
  if (!r) return null
  const lines = r.output.trim() ? r.output.trim().split('\n').length : 0
  const how = r.error
    ? 'didn’t start'
    : r.stopped
      ? 'stopped'
      : r.timedOut
        ? `stopped after ${view.timeoutSec} s`
        : `exit code ${r.exitCode}${r.exitCode === 0 ? ' (fine)' : ''}`
  return (
    <details className="tess-output" onToggle={(e) => e.currentTarget.open && onOpen()}>
      <summary>
        Output: {lines} line{lines === 1 ? '' : 's'}, {how}, {(r.durationMs / 1000).toFixed(1)} s{r.truncated ? ', middle left out' : ''}
      </summary>
      <pre className="tess-cmd">{view.command}</pre>
      <pre className="tess-output-text">{r.error ?? (r.output || '(nothing printed)')}</pre>
    </details>
  )
}

// The mascot in the card's corner, with the microphone level while it listens.
function CardFace({ level }: { level: number }) {
  return <EvaniMascot state={useMascotState()} size={24} level={level} className="tess-card-face" />
}

// The voice card's actions that are messages to Claude, so pictures can go with them.
const PICTURE_TOOLS = new Set(['send_task', 'queue_message', 'steer_thread'])

function TessCard({ phase, answer, wakeWord, level, speaking, state, autoSeconds, onCancel, onDone, onSend, onPick, onEdit, onRetarget, onClose, onConfirm, onAnswer, onPin, pics }: CardProps) {
  const name = (id: string) => state.projects.find((p) => p.id === id)?.name ?? '?'
  const listeningForAnswer = answer?.status === 'open'
  const hearingAnswer = listeningForAnswer && answer.hearing
  // How to answer by voice once the answer window has closed.
  const later = answer ? '' : wakeWord ? ' (after “Hey Evani”)' : ' (press push-to-talk first)'
  const label = listeningForAnswer
    ? hearingAnswer
      ? 'Listening…'
      : 'Listening for your answer…'
    : phase.kind === 'listening'
      ? 'Listening…'
      : phase.kind === 'thinking'
        ? phase.note
        : phase.kind === 'review'
          ? phase.deadline
            ? 'Sending in a moment'
            : 'Send this?'
          : phase.kind === 'choose'
            ? 'Which project?'
            : phase.kind === 'confirm'
              ? phase.action.command
                ? 'Run this command?'
                : 'Shall I?'
              : phase.kind === 'ask'
                ? 'A question'
                : ''

  return (
    <div className={`tess tess-${phase.kind}${phase.kind === 'done' ? ` tess-${phase.tone}` : ''}`} role="dialog" aria-label="EVANI AI" aria-live="polite">
      <div className="tess-head">
        <CardFace level={level} />
        <strong>EVANI AI</strong>
        <span className="muted small ellipsis">{label}</span>
        {listeningForAnswer && !hearingAnswer && <AnswerRing key={answer.id} answer={answer} className="tess-ring" />}
        {(phase.kind === 'listening' || hearingAnswer) && (
          <span className={`tess-level${speaking ? ' speaking' : ''}`}>
            <span style={{ width: `${Math.round(level * 100)}%` }} />
          </span>
        )}
        <span className="spacer" />
        {!(phase.kind === 'thinking' && phase.sending && !phase.command) && (
          <button
            className="icon-button small"
            title={phase.kind === 'done' ? 'Close' : phase.kind === 'thinking' && phase.command ? 'Stop the command (Esc)' : 'Cancel (Esc)'}
            onClick={phase.kind === 'done' ? onClose : onCancel}
          >
            ×
          </button>
        )}
      </div>

      {phase.kind === 'listening' && (
        <>
          <div className={`tess-transcript${phase.text ? '' : ' muted'}`}>{phase.text || (phase.via === 'key' ? 'Go ahead…' : 'Yes?')}</div>
          <div className="row end">
            <span className="muted small">Pause to finish, or say “send”. “Cancel” stops.</span>
            <span className="spacer" />
            <button onClick={onCancel}>Cancel</button>
            <button className="primary" onClick={onDone}>
              Done
            </button>
          </div>
        </>
      )}

      {phase.kind === 'thinking' && <div className="tess-transcript">{phase.heard || '…'}</div>}
      {phase.kind === 'thinking' && phase.command && (
        <>
          <pre className="tess-cmd">{phase.command}</pre>
          <div className="row end">
            <span className="muted small">Running…</span>
            <span className="spacer" />
            <button onClick={onCancel}>Stop</button>
          </div>
        </>
      )}

      {phase.kind === 'confirm' && phase.action.command && <CommandConfirm view={phase.action.command} heard={phase.heard} later={later} onConfirm={onConfirm} />}

      {phase.kind === 'confirm' && !phase.action.command && (
        <>
          <div className="tess-transcript">{phase.action.question ?? phase.action.summary}</div>
          <div className="muted small">You said: {phase.heard}</div>
          <div className="row end">
            <span className="muted small">Say “yes” or “no”{later}.</span>
            <span className="spacer" />
            <button onClick={() => onConfirm(false)}>No</button>
            <button className="primary" onClick={() => onConfirm(true)}>
              Yes
            </button>
          </div>
        </>
      )}

      {phase.kind === 'ask' && (
        <>
          <div className="tess-transcript">{phase.question}</div>
          {phase.options.length > 0 && (
            <div className="tess-choices">
              {phase.options.map((o) => (
                <button key={o} className="primary" onClick={() => onAnswer(o)}>
                  {o}
                  {phase.recommended === o && <span className="rec-badge">Recommended</span>}
                </button>
              ))}
            </div>
          )}
          <div className="row end">
            <span className="muted small">
              Answer out loud{later}
              {phase.options.length ? ', or click' : ''}. Nothing happens until you do.
            </span>
            <span className="spacer" />
            <button onClick={onCancel}>Cancel</button>
          </div>
        </>
      )}

      {phase.kind === 'review' && (
        <>
          <div className="tess-target">
            <span className="muted small">To</span>
            <select
              value={phase.projectId}
              onChange={(e) => onRetarget(e.target.value)}
              title="Send it to another project"
              disabled={!!phase.action && !RETARGETABLE.has(phase.action.tool)}
            >
              {state.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <span className="muted small">
              {ROUTE_NOTE[phase.route]}
              {phase.confidence !== undefined ? ` (${Math.round(phase.confidence * 100)}% sure)` : ''}
            </span>
          </div>
          {phase.question && <div className="tess-question">{phase.question}</div>}
          <ImageBox attach={pics}>
          <Dictate>
            <textarea
              className="tess-edit"
              data-slash=""
              rows={2}
              value={phase.text}
              readOnly={!!phase.action && !['send_task', 'queue_message', 'steer_thread'].includes(phase.action.tool)}
              onPaste={pics.onPaste}
              onChange={(e) => onEdit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  onSend()
                }
              }}
            />
          </Dictate>
          </ImageBox>
          {phase.deadline && <div key={phase.deadline} className="tess-countdown" style={{ animationDuration: `${Math.max(0, phase.deadline - Date.now())}ms` }} />}
          <div className="row end">
            <span className="muted small">
              {phase.deadline
                ? `Sends in ${autoSeconds} s unless you cancel. Editing stops the timer.`
                : `Say ${phase.question ? '“yes” or “no”' : '“send” or “cancel”'}${later}, or press Enter.`}
            </span>
            <span className="spacer" />
            <ImagePickButton attach={pics} />
            <button onClick={onCancel}>Cancel</button>
            <button className="primary" onClick={onSend} disabled={!phase.text.trim() || pics.adding}>
              Send now
            </button>
          </div>
        </>
      )}

      {phase.kind === 'choose' && (
        <>
          <ImageBox attach={pics}>
            <Dictate>
              <textarea className="tess-edit" rows={2} value={phase.text} onPaste={pics.onPaste} onChange={(e) => onEdit(e.target.value)} />
            </Dictate>
          </ImageBox>
          {phase.note && <div className="muted small">{phase.note}</div>}
          <div className="tess-choices">
            {phase.choices.map((id) => (
              <button key={id} className="primary" onClick={() => onPick(id)}>
                {name(id)}
              </button>
            ))}
            <select value="" onChange={(e) => e.target.value && onPick(e.target.value)} title="Another project">
              <option value="">Other…</option>
              {state.projects
                .filter((p) => !phase.choices.includes(p.id))
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </select>
          </div>
          <div className="row end">
            <span className="muted small">Say the project’s name{later} or click it. Nothing is sent until you choose.</span>
            <span className="spacer" />
            <ImagePickButton attach={pics} />
            <button onClick={onCancel}>Cancel</button>
          </div>
        </>
      )}

      {phase.kind === 'done' && <div className="tess-transcript">{phase.message}</div>}
      {phase.kind === 'done' && phase.command?.result && <CommandOutput view={phase.command} onOpen={onPin} />}

      {listeningForAnswer && (
        <div className={`tess-answer${answer.text ? '' : ' muted'}`}>
          {hearingAnswer ? answer.text || '…' : phase.kind === 'done' ? 'Just answer: no need to say “Hey Evani”. “Never mind” stops.' : 'Just answer: no need to say “Hey Evani”.'}
        </div>
      )}
    </div>
  )
}
