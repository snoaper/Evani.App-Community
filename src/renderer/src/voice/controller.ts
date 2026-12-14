// The page side of listening: the microphone, the capture worklet and the
// speech worker. The worker and models are warmed up in the background after
// the window appears and then kept for the whole app session, so dictation
// starts at once (src/shared/speechModelLife.ts); the microphone opens only
// when something listens.
//
//   warmUp()    the background load after the window appears (App.tsx)
//   start()     EVANI AI's load of the worker and models (joins the warm one)
//   openMic()   start the microphone (16 kHz, echo cancellation); closeMic() stops it
//   send()      tell the listening loop what to listen for, push-to-talk, etc.
//   dictate()   the message boxes' microphone button: one recording, typed
//               where the caret is. Works with EVANI AI off too (the same
//               worker and models).
//
// There is one microphone and one worker for both. The mic arbiter
// (src/shared/micArbiter.ts) decides who has it: no dictation while EVANI AI is
// mid-command; while dictating, EVANI AI's wake listening and push-to-talk wait.

import { useSyncExternalStore } from 'react'
import type { EngineEvent, EngineMode } from '../../../shared/voiceEngine'
import { voiceSettings, type VoiceModelId } from '../../../shared/voice'
import type { DictationEvent, DictationOptions } from '../../../shared/dictation'
import { BLOCK_REASON, createMicArbiter, type MicState } from '../../../shared/micArbiter'
import {
  findWindowsMic,
  MicError,
  micErrorFor,
  NO_SOUND_TEXT,
  noSoundMessage,
  openMicWithFallback,
  silentFallbackNote,
  type MicHow
} from '../../../shared/micResolve'
import { createSpeechModelLife, type WarmState } from '../../../shared/speechModelLife'
import {
  addMicStart,
  createMicStartTimer,
  micStartLine,
  preRollSamples,
  readMicStarts,
  silenceVerdict,
  STANDBY_GRACE_MS,
  standbyPlan,
  MIC_START_LOG_KEY,
  type MicStart,
  type MicStartStore
} from '../../../shared/micStart'
import { api } from '../util'
import type { FromWorker, ToWorker } from './voice.worker'
import workletUrl from './capture.worklet.ts?worker&url'

export interface ListenState {
  status: 'off' | 'loading' | 'ready' | 'error'
  loadingText?: string
  error?: string
  micLive: boolean // sound is flowing to the speech worker (not while the microphone only stands by)
  micError?: string
  micNote?: string // a small one-time note (the picked microphone wasn't there: using the default)
  speaking: boolean
  level: number // 0..1, recent microphone level
}

let state: ListenState = { status: 'off', micLive: false, speaking: false, level: 0 }
const listeners = new Set<() => void>()

function set(changes: Partial<ListenState>): void {
  state = { ...state, ...changes }
  listeners.forEach((l) => l())
}

export const getListenState = (): ListenState => state

export function useListenState(): ListenState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state
  )
}

let worker: Worker | null = null
let booting: Promise<void> | null = null // resolves when the worker is ready
let loadedModel: VoiceModelId | null = null
let tessActive = false // VoiceLayer is mounted (voice control on)
let eventHandler: (e: EngineEvent) => void = () => {}
let ctx: AudioContext | null = null
let stream: MediaStream | null = null
let node: AudioWorkletNode | null = null
let source: MediaStreamAudioSourceNode | null = null

export function onEngineEvent(handler: (e: EngineEvent) => void): void {
  eventHandler = handler
}

function post(m: ToWorker, transfer: Transferable[] = []): void {
  worker?.postMessage(m, transfer)
}

// When the worker is loaded and let go (src/shared/speechModelLife.ts): kept for the
// whole session, loaded again only for another model or after a failure.
const life = createSpeechModelLife<VoiceModelId>({
  loadedModel: () => (worker ? loadedModel : null),
  failed: () => state.status === 'error',
  inUse: () => mic.get().dictating,
  boot: (model, prompt) => boot(model, prompt),
  unload: () => terminate()
})

// Load the worker and the models for EVANI AI. Resolves when it's ready to listen.
export function start(model: VoiceModelId, prompt: string): Promise<void> {
  tessActive = true
  return life.ensure(model, prompt)
}

// The background warm-up after the window appears (App.tsx). Never throws.
export const warmUp = (model: VoiceModelId): Promise<WarmState> => life.warmUp(model)
export const skipWarmUp = (): void => life.skip()

export interface WarmInfo {
  state: WarmState
  error: string
}
let warmInfo: WarmInfo = { state: life.warmState(), error: '' }
life.subscribe(() => (warmInfo = { state: life.warmState(), error: life.warmError() }))
// The mic button's ready state (DictationButton.tsx).
export function useWarmState(): WarmInfo {
  return useSyncExternalStore(life.subscribe, () => warmInfo)
}

function boot(model: VoiceModelId, prompt: string): Promise<void> {
  if (worker && booting) {
    if (prompt) post({ type: 'prompt', text: prompt })
    return booting
  }
  set({ status: 'loading', loadingText: 'Starting…', error: undefined })
  worker = new Worker(new URL('./voice.worker.ts', import.meta.url), { type: 'module', name: 'vibedeck-voice' })
  loadedModel = model
  const w = worker
  booting = new Promise<void>((resolve, reject) => {
    w.onmessage = async (e: MessageEvent<FromWorker>) => {
      const m = e.data
      switch (m.type) {
        case 'loading':
          set({ loadingText: m.text })
          return
        case 'ready':
          set({ status: 'ready', loadingText: undefined })
          resolve()
          return
        case 'error':
          if (m.fatal) {
            set({ status: 'error', error: m.message })
            reject(new Error(m.message))
          } else eventHandler({ type: 'error', message: m.message })
          return
        case 'file': {
          // A model file from the app-data folder (never the network).
          const data = await api.voiceFile(m.path).catch(() => null)
          const bytes = data ? new Uint8Array(data) : null
          if (worker === w) w.postMessage({ type: 'file', id: m.id, data: bytes } satisfies ToWorker, bytes ? [bytes.buffer] : [])
          return
        }
        case 'event':
          if (m.event.type === 'speech') set({ speaking: m.event.speaking })
          eventHandler(m.event)
          return
        case 'dictation':
          onDictationEvent(m.event)
          return
      }
    }
    w.onerror = (e) => {
      set({ status: 'error', error: e.message || 'The speech worker stopped.' })
      reject(new Error(e.message))
      onDictationEvent({ type: 'error', message: e.message || 'The speech worker stopped.' })
    }
    post({ type: 'init', model, prompt })
    // Your own spellings of the name (Teach EVANI AI your voice), from settings.
    if (wakeAliases) post({ type: 'aliases', list: wakeAliases })
    else
      api
        .getState()
        .then((s) => {
          wakeAliases ??= voiceSettings(s.settings).wakeAliases
          if (worker === w) post({ type: 'aliases', list: wakeAliases })
        })
        .catch(() => {})
  })
  booting.catch(() => {})
  return booting
}

function terminate(): void {
  closeStream()
  worker?.terminate()
  worker = null
  booting = null
  loadedModel = null
  set({ status: 'off', loadingText: undefined, speaking: false, level: 0 })
}

// Voice control turned off: EVANI AI lets go of the microphone and stops listening,
// but the worker and models stay loaded for dictation (speechModelLife.ts). A
// dictation under way keeps the microphone until it ends.
export function stop(): void {
  tessActive = false
  eventHandler = () => {}
  mic.setTess({ tessBusy: false, tessWantsMic: false })
  post({ type: 'mode', mode: 'off' })
  life.released()
  settle()
}

// Opening takes a moment; a close (or another open) meanwhile must never leave
// a microphone running that nothing will stop.
let opening: Promise<void> | null = null
let micGeneration = 0

// EVANI AI wants the microphone (listening for "Hey Evani", or a command).
export function openMic(micId: string): Promise<void> {
  mic.setTess({ tessWantsMic: true })
  return openStream(micId).then(() => {
    if (mic.get().tessWantsMic && !gateLive) openGate(0)
  })
}

// EVANI AI is done with it; it stays open while dictation needs it (and stands by while the window
// is in front: settle()).
export function closeMic(): void {
  mic.setTess({ tessWantsMic: false })
  settle()
}

// ---- The capture gate and standby (src/shared/micStart.ts) ----
// The stream is closed, standing by (gate shut: the worklet keeps the last second in memory and
// sends nothing) or live (gate open: sound goes to the speech worker, tagged with the session).

type Voice = ReturnType<typeof voiceSettings>
let voiceCache: Voice | null = null // the voice settings as last read (no round trip on a press)
let gateLive = false
let gateSession = 0
let streamFor = '' // the saved microphone the stream was opened for
let streamNote = '' // a note from a standby open, said at the next press
let streamLabel = ''
let streamHow: MicHow = 'default' // how the open stream's microphone was chosen (src/shared/micResolve.ts)
const liveWaiters = new Map<number, { resolve(at: number): void; reject(e: Error): void }>()

const micKey = (micId: string, micLabel = '') => `${micId}|${micLabel}`

// Settings › Voice saved, or a dictation read the settings: keep them for the next press.
export function setVoiceCache(v: Voice): void {
  const before = voiceCache ? micKey(voiceCache.micId, voiceCache.micLabel) : null
  voiceCache = v
  // Another microphone picked: a standing-by stream for the old one is let go and opened again.
  if (before !== null && before !== micKey(v.micId, v.micLabel) && stream && !gateLive && !opening) {
    closeStream()
    standbyTick()
  }
}

function openGate(preRoll: number): number {
  const session = ++gateSession
  gateLive = true
  resumeIfHeld()
  node?.port.postMessage({ type: 'gate', live: true, session, preRoll })
  // micLive (EVANI AI's indicators) means sound is flowing: never while only standing by.
  if (!state.micLive) set({ micLive: true })
  return session
}

// A new audio context is 'suspended' for a moment while its device starts; resuming it then only
// slows the start. One still suspended after that (held until a click by the page's autoplay rule) is
// resumed at the press, which is a click.
let ctxMadeAt = 0
let ctxRunningAfter: number | null = null
function resumeIfHeld(): void {
  const c = ctx
  if (!c || c.state !== 'suspended') return
  const wait = ctxMadeAt + 1000 - performance.now()
  if (wait <= 0) c.resume().catch(() => {})
  else
    setTimeout(() => {
      if (ctx === c && c.state === 'suspended' && gateLive) c.resume().catch(() => {})
    }, wait)
}

function closeGate(): void {
  gateLive = false
  node?.port.postMessage({ type: 'gate', live: false })
  if (state.micLive || state.level || state.speaking) set({ micLive: false, level: 0, speaking: false })
}

// The first wait ended with no sound: dictate() retries once, quietly, on a freshly opened microphone (the system
// default when the first was one picked in Settings). The second (NoSound) shows the notice, naming the microphone
// and saying when Windows has it muted or turned all the way down (noSoundText).
class NoSoundYet extends Error {}
class NoSound extends Error {}
const MIC_WINDOWS_WAIT_MS = 2500 // how long the notice waits for Windows' mute and level

async function noSoundText(label: string): Promise<string> {
  const read = api.voiceMicWindows?.().catch(() => null) ?? Promise.resolve(null)
  const list = await Promise.race([read, new Promise<null>((r) => setTimeout(() => r(null), MIC_WINDOWS_WAIT_MS))])
  return noSoundMessage(label, findWindowsMic(list, label))
}

// Resolves with the time the first live sound frame of `session` reached the page. Silence is judged only on
// time the capture really ran (src/shared/micStart.ts silenceVerdict): an audio context still waking up, or held
// until a click, is asked again and waited for; it never counts as a silent microphone.
function waitLive(session: number, retried = false): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const gateAt = performance.now()
    let runningSince: number | null = null
    const timer = setInterval(() => {
      const now = performance.now()
      const c = ctx
      if (node && c?.state === 'running') runningSince ??= now
      else {
        runningSince = null
        if (c?.state === 'suspended' && now - ctxMadeAt >= 1000) c.resume().catch(() => {})
      }
      const verdict = silenceVerdict({ now, gateAt, runningSince, retried })
      if (verdict === 'wait') return
      liveWaiters.delete(session)
      clearInterval(timer)
      reject(verdict === 'retry' ? new NoSoundYet(NO_SOUND_TEXT) : new NoSound(NO_SOUND_TEXT))
    }, 200)
    liveWaiters.set(session, {
      resolve: (at) => {
        clearInterval(timer)
        resolve(at)
      },
      reject: (e) => {
        clearInterval(timer)
        reject(e)
      }
    })
  })
}

// Who needs the sound changed: live for EVANI AI or a dictation; otherwise stand by (window in
// front) or let the microphone go.
function settle(): void {
  const m = mic.get()
  if (m.dictating || m.tessWantsMic) return
  if (stream && standbyHold()) {
    if (gateLive) closeGate()
    return
  }
  closeStream()
  standbyTick()
}

let standbyOn = false // turned on once dictation can work (useSpeechWarmUp; never in a test start)
let standbyFailAt: number | null = null
let releaseTimer: ReturnType<typeof setTimeout> | null = null

const standbyHold = (): boolean =>
  standbyPlan({
    focused: document.hasFocus(),
    visible: document.visibilityState === 'visible',
    speechReady: standbyOn,
    lastFailAt: standbyFailAt,
    now: performance.now()
  }).hold

function standbyTick(): void {
  const m = mic.get()
  const busy = m.dictating || m.tessWantsMic
  if (standbyHold()) {
    if (releaseTimer) clearTimeout(releaseTimer)
    releaseTimer = null
    if (stream || opening || busy) return
    const v = voiceCache
    openStream(v?.micId ?? '', v, null, true).catch(() => {
      standbyFailAt = performance.now()
    })
    return
  }
  // Behind another window, minimised or hidden: let go after a short grace (alt-tab and back keeps it).
  if (!stream && !opening) return
  if (busy || releaseTimer) return
  releaseTimer = setTimeout(() => {
    releaseTimer = null
    const now = mic.get()
    if (!now.dictating && !now.tessWantsMic && !standbyHold()) closeStream()
  }, STANDBY_GRACE_MS)
}

// For checks (scripts/mic-start-check.mjs): where the microphone stands.
export const micDebug = () => ({ stream: !!stream, opening: !!opening, gateLive, ctxState: ctx?.state ?? null, ctxRunningAfter, standbyOn, releasing: !!releaseTimer })

// Dictation can work (the speech model is there): stand by while the window is in front.
export function enableMicStandby(): void {
  if (standbyOn) return
  standbyOn = true
  window.addEventListener('focus', standbyTick)
  window.addEventListener('blur', standbyTick)
  document.addEventListener('visibilitychange', standbyTick)
  // Quitting or reloading: the microphone goes at once.
  window.addEventListener('pagehide', () => {
    standbyOn = false
    if (!mic.get().dictating && !mic.get().tessWantsMic) closeStream()
  })
  // A microphone plugged in or out: a standing-by stream is opened again on the right one.
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    if (stream && !gateLive && !opening) {
      closeStream()
      standbyTick()
    }
  })
  standbyTick()
}

// forceDefault: the system default microphone whatever is picked (the quiet retry after a picked one sent no sound).
function openStream(micId: string, known?: Voice | null, timer?: MicTimer | null, quiet = false, forceDefault = false): Promise<void> {
  // An open under way is waited for to its end, even once it has the microphone: its capture worklet may still
  // be loading, and a gate opened before it is there would reach nothing (the press that lands while the window's
  // standby open is half done: the false "no sound" error of 2026-11-18).
  if (opening) return opening
  if (stream && node) return Promise.resolve()
  if (stream) closeStream() // never finished: opened again
  const gen = ++micGeneration
  const current = () => gen === micGeneration
  opening = (async () => {
    let s: MediaStream
    try {
      // The picked microphone by id, then by name, then the system default
      // (src/shared/micResolve.ts); an error only when none is available.
      const latest = known ?? (await api.getState().then((st) => voiceSettings(st.settings)).catch(() => null))
      if (latest && !known) voiceCache = latest
      const saved = forceDefault ? { micId: '', micLabel: '' } : { micId: micId || latest?.micId || '', micLabel: latest?.micLabel ?? '' }
      const opened = await openMicWithFallback<MediaStream>(
        {
          enumerate: async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput'),
          open: (c) =>
            navigator.mediaDevices.getUserMedia({
              audio: {
                deviceId: c.deviceId ? { exact: c.deviceId } : undefined,
                channelCount: 1,
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
              },
              video: false
            }),
          labelOf: (st) => st.getAudioTracks()[0]?.label ?? ''
        },
        saved
      )
      s = opened.stream
      timer?.mark('stream', performance.now())
      streamFor = micKey(saved.micId, saved.micLabel)
      streamLabel = opened.resolution.label || s.getAudioTracks()[0]?.label || ''
      streamHow = opened.resolution.how
      streamNote = ''
      if (opened.resolution.note) {
        if (quiet) streamNote = opened.resolution.note
        else announceMicNote(opened.resolution.note, saved)
      }
      if (opened.remember && latest)
        api.setSettings({ voice: { ...latest, micId: opened.remember.micId, micLabel: opened.remember.micLabel } }).catch(() => {})
    } catch (e) {
      const message = e instanceof MicError ? e.message : micErrorFor((e as Error).name, (e as Error).message).message
      if (current() && !quiet) set({ micLive: false, micError: message })
      throw new Error(message)
    }
    if (!current()) return s.getTracks().forEach((t) => t.stop()) // closed while opening
    // Ask for 16 kHz (Chromium resamples well); the worklet resamples otherwise.
    let c: AudioContext
    try {
      c = new AudioContext({ sampleRate: 16000, latencyHint: 'playback' })
    } catch {
      c = new AudioContext({ latencyHint: 'playback' })
    }
    stream = s
    ctx = c
    ctxMadeAt = performance.now()
    ctxRunningAfter = c.state === 'running' ? 0 : null
    c.addEventListener('statechange', () => {
      if (ctx === c && c.state === 'running' && ctxRunningAfter === null) ctxRunningAfter = Math.round(performance.now() - ctxMadeAt)
    })
    try {
      await c.audioWorklet.addModule(workletUrl)
    } catch (e) {
      if (current()) closeStream() // never left half made: the next open starts afresh
      throw e
    }
    if (!current()) return
    node = new AudioWorkletNode(c, 'vibedeck-capture', { numberOfInputs: 1, numberOfOutputs: 0 })
    const channel = new MessageChannel()
    node.port.postMessage({ type: 'port', port: channel.port1 }, [channel.port1])
    post({ type: 'audio', port: channel.port2 }, [channel.port2])
    node.port.onmessage = (e) => {
      if (e.data?.type === 'level') {
        const level = Math.min(1, Math.sqrt(e.data.rms) * 2.2)
        if (Math.abs(level - state.level) > 0.02) set({ level })
      } else if (e.data?.type === 'live') {
        const w = liveWaiters.get(e.data.session)
        liveWaiters.delete(e.data.session)
        w?.resolve(performance.now())
      }
    }
    source = c.createMediaStreamSource(s)
    source.connect(node)
    timer?.mark('graph', performance.now())
    // A microphone unplugged while listening (standing by: it is just opened again).
    s.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (stream !== s) return
      const wasLive = gateLive
      closeStream()
      if (!wasLive) return standbyTick()
      set({ micError: 'The microphone was disconnected.' })
      if (mic.get().dictating) {
        post({ type: 'dictateCancel' })
        onDictationEvent({ type: 'error', message: 'The microphone was disconnected.' })
      }
    })
    standbyFailAt = null
    if (state.micError) set({ micError: undefined })
  })().finally(() => {
    if (current()) opening = null
  })
  return opening
}

function closeStream(): void {
  micGeneration++
  opening = null
  gateLive = false
  streamFor = ''
  streamNote = ''
  if (releaseTimer) clearTimeout(releaseTimer)
  releaseTimer = null
  for (const w of liveWaiters.values()) w.reject(new Error('The microphone was closed.'))
  liveWaiters.clear()
  source?.disconnect()
  node?.port.close()
  node?.disconnect()
  stream?.getTracks().forEach((t) => t.stop())
  ctx?.close().catch(() => {})
  source = null
  node = null
  stream = null
  ctx = null
  if (state.micLive || state.level) set({ micLive: false, level: 0, speaking: false })
}

// The picked microphone isn't plugged in and the default is used: say so once
// per picked microphone (not on every recording). Dictation shows it as a toast.
let notedMic: string | null = null
let pendingNote: ((message: string) => void) | null = null
function announceMicNote(message: string, saved: { micId: string; micLabel: string }): void {
  const key = saved.micId + '|' + saved.micLabel
  if (notedMic === key) return
  notedMic = key
  set({ micNote: message })
  pendingNote?.(message)
}

// Teach EVANI AI your voice saved new aliases: use them straight away.
let wakeAliases: string[] | null = null
export function setWakeAliases(list: string[]): void {
  wakeAliases = list
  post({ type: 'aliases', list })
}

export const setMode = (mode: EngineMode) => post({ type: 'mode', mode })
export const setDeaf = (on: boolean) => post({ type: 'deaf', on })
export const setPrompt = (text: string) => post({ type: 'prompt', text })
export const toggleCommand = () => {
  if (!mic.get().dictating) post({ type: 'toggle' }) // push-to-talk waits while dictating
}
export const finishCommand = () => post({ type: 'finish' })
export const cancelCommand = () => post({ type: 'cancel' })
// The answer window (src/shared/answerWindow.ts): after EVANI AI asks something,
// listen for the reply without the wake phrase. Never while dictating.
export function listenForAnswer(id: number, waitMs: number): void {
  if (mic.get().dictating) throw new Error('Dictating.')
  if (state.status !== 'ready' || !worker) throw new Error('Voice isn’t ready.')
  post({ type: 'answer', id, waitMs })
}
export const stopAnswer = (id: number) => post({ type: 'answerStop', id })

// ---- Sharing the microphone (see src/shared/micArbiter.ts) ----

const mic = createMicArbiter()

export const getMicState = (): MicState => mic.get()
// Changes to who has the microphone (EVANI AI's voice stops when dictation starts: tts.ts).
export const subscribeMic = (listener: () => void): (() => void) => mic.subscribe(listener)

export function useMicState(): MicState {
  return useSyncExternalStore(mic.subscribe, mic.get)
}

// VoiceLayer reports whether EVANI AI is mid-command (dictation waits meanwhile).
export const setTessBusy = (busy: boolean) => mic.setTess({ tessBusy: busy })
export const isDictating = () => mic.get().dictating
// Why dictation can't start right now ('' if it can).
export const dictationBlocked = (): string => {
  const why = mic.blocked()
  return why ? BLOCK_REASON[why] : ''
}

// ---- Dictation ----

export type DictateEvent = DictationEvent | { type: 'recording' } | { type: 'notice'; message: string }

export interface DictateRequest {
  model: VoiceModelId
  micId: string
  prompt: string // project names and glossary terms (dictationPrompt)
  options?: DictationOptions
  pressAt?: number // performance.now() of the click or shortcut (its event's timeStamp)
  contextAt?: number // when the settings and prompt were in hand (performance.now())
  voice?: Voice // the voice settings already read (no round trip for the microphone's name)
  onEvent(e: DictateEvent): void
}

export interface DictateHandle {
  stop(): void // finish now and transcribe
  cancel(): void // drop it (Esc)
}

let dictationHandler: ((e: DictationEvent) => void) | null = null

function onDictationEvent(e: DictationEvent): void {
  dictationHandler?.(e)
}

// ---- Start timings (src/shared/micStart.ts) ----

type MicTimer = ReturnType<typeof createMicStartTimer>
let startedOnce = false // the first start since the app opened is reported apart
let pendingStart: { timer: MicTimer; label: string; saved: boolean } | null = null

const startStore: MicStartStore = {
  get: () => {
    try {
      return localStorage.getItem(MIC_START_LOG_KEY)
    } catch {
      return null
    }
  },
  set: (text) => {
    try {
      localStorage.setItem(MIC_START_LOG_KEY, text)
    } catch {
      /* off */
    }
  }
}

const startListeners = new Set<() => void>()
let starts: MicStart[] = readMicStarts(startStore)
export const getMicStarts = (): MicStart[] => starts
export function useMicStarts(): MicStart[] {
  return useSyncExternalStore(
    (l) => {
      startListeners.add(l)
      return () => startListeners.delete(l)
    },
    () => starts
  )
}

function saveStart(): void {
  const p = pendingStart
  if (!p || p.saved) return
  p.saved = true
  pendingStart = null
  const result = p.timer.result(Date.now(), p.label)
  if (!result) return
  starts = addMicStart(startStore, result)
  document.documentElement.dataset.micStart = String(result.frameMs) // for checks
  console.info(micStartLine(result))
  startListeners.forEach((l) => l())
}

// The mic button drew "listening" (DictationButton.tsx, after the paint): the start is complete.
export function markListeningShown(at = performance.now()): void {
  if (!pendingStart) return
  pendingStart.timer.mark('shown', at)
  saveStart()
}

// One recording. Events arrive through onEvent: 'recording' once the
// microphone is live (its first sound frame has arrived), then the dictation's
// own events, ending with exactly one of result / empty / cancelled / error.
export function dictate(req: DictateRequest): DictateHandle {
  // arming: the worker has the dictation, the first live sound frame is on its way
  let phase: 'starting' | 'arming' | 'recording' | 'done' = 'starting'
  const pressAt = req.pressAt ?? performance.now()
  const timer = createMicStartTimer(pressAt, stream && !opening ? 'standby' : 'cold', !startedOnce)
  startedOnce = true
  if (req.contextAt !== undefined) timer.mark('context', req.contextAt)
  if (req.voice) voiceCache = req.voice
  const finish = (e?: DictationEvent) => {
    if (phase === 'done') return
    phase = 'done'
    dictationHandler = null
    pendingNote = null
    mic.endDictation()
    saveStart() // "listening" never drawn (cancelled at once): kept without it
    settle() // stands by again while the window is in front, else lets the microphone go
    life.released() // the model stays loaded: the next dictation starts at once
    if (e) req.onEvent(e)
  }

  if (!mic.beginDictation()) {
    const why = mic.blocked()
    setTimeout(() => req.onEvent({ type: 'error', message: BLOCK_REASON[why ?? 'dictating'] }))
    return { stop() {}, cancel() {} }
  }
  pendingNote = (message) => req.onEvent({ type: 'notice', message })
  dictationHandler = (e) => {
    if (phase === 'done') return
    if (e.type === 'result' || e.type === 'empty' || e.type === 'cancelled') return finish(e)
    if (e.type === 'error') {
      post({ type: 'dictateCancel' })
      return finish(e)
    }
    req.onEvent(e)
  }

  ;(async () => {
    try {
      // Warm already (the usual case): at once. Otherwise (no warm-up yet, or it failed) loaded
      // now, as before; EVANI AI's own model isn't swapped from under her.
      if (tessActive && worker && loadedModel !== req.model && state.status !== 'error') await boot(loadedModel!, '')
      else await life.ensure(req.model, '')
      timer.mark('model', performance.now())
      if (phase !== 'starting') return
      // Standing by on another microphone (just picked in Settings): opened again on this one.
      const want = micKey(req.micId || req.voice?.micId || voiceCache?.micId || '', req.voice?.micLabel ?? voiceCache?.micLabel ?? '')
      if (stream && !opening && !gateLive && streamFor && streamFor !== want) {
        closeStream()
        timer.setHow('cold')
      }
      if (stream && !opening) timer.mark('stream', performance.now())
      else timer.setHow('cold')
      await openStream(req.micId, req.voice ?? voiceCache, timer)
      if (phase !== 'starting') return
      if (streamNote) {
        announceMicNote(streamNote, { micId: req.micId, micLabel: req.voice?.micLabel ?? '' })
        streamNote = ''
      }
      // The dictation first, then the gate: the sound since the press (kept in the standby ring,
      // or since the microphone opened) goes to it, never anything from before the press.
      const session = gateSession + 1
      post({ type: 'dictate', prompt: req.prompt, options: req.options, session })
      openGate(preRollSamples(performance.now() - pressAt))
      phase = 'arming'
      let liveAt: number
      try {
        liveAt = await waitLive(session)
      } catch (e) {
        if (!(e instanceof NoSoundYet) || phase !== 'arming') throw e
        // One quiet retry on a freshly opened microphone (the first may never have started). The worker's
        // dictation goes on and takes the new stream's sound; the error shows only if this one is silent too.
        // A microphone picked in Settings that sent nothing is retried on the system default instead (gone
        // quiet after a USB or Bluetooth hiccup, 7 Dec 2026), saying so once the default's sound arrives.
        const tried = streamLabel
        const picked = streamHow === 'exact' || streamHow === 'label'
        closeStream()
        timer.setHow('cold')
        await openStream(req.micId, req.voice ?? voiceCache, null, false, picked)
        if (phase !== 'arming') return
        liveAt = await waitLive(openGate(0), true)
        if (picked && phase === 'arming') req.onEvent({ type: 'notice', message: silentFallbackNote(tried, streamLabel) })
      }
      if (phase !== 'arming') return
      timer.mark('frame', liveAt)
      pendingStart = { timer, label: streamLabel, saved: false }
      phase = 'recording'
      req.onEvent({ type: 'recording' })
    } catch (e) {
      // The words first (Windows' mute takes a moment to read), then the worker's dictation is cancelled: its
      // "cancelled" answer would otherwise end the press before the error is said.
      const message = e instanceof NoSound ? await noSoundText(streamLabel) : (e as Error)?.message || String(e)
      if (phase === 'arming') post({ type: 'dictateCancel' })
      finish({ type: 'error', message })
    }
  })()

  return {
    stop() {
      if (phase === 'recording') post({ type: 'dictateStop' })
      else if (phase === 'arming') post({ type: 'dictateCancel' })
      else if (phase === 'starting') finish({ type: 'cancelled' })
    },
    cancel() {
      if (phase === 'recording' || phase === 'arming') post({ type: 'dictateCancel' })
      else if (phase === 'starting') finish({ type: 'cancelled' })
    }
  }
}
