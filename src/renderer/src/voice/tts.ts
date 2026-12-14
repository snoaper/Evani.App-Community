// EVANI AI's voice in the window: speak(text) says a reply with the voice picked in
// Settings > Voice (src/shared/tts.ts), sentence by sentence so long replies
// start straight away.
//
//   kokoro   each sentence is turned into audio by Evani.App's speech process
//            (src/main/tts.ts) and played here with Web Audio, gaplessly with
//            a short pause between sentences
//   system   the computer's own offline voices (speechSynthesis)
// If the chosen voice can't be used (Kokoro not downloaded, or it fails part
// way through), the best of the computer's voices says it instead.
//
// Microphone etiquette: while EVANI AI talks, the listening loop is deaf (she
// never hears herself), and a little after she stops. She stops talking when
// you start dictating (src/shared/micArbiter.ts), press push-to-talk or start a
// new command, and never starts while you're dictating.

import { useSyncExternalStore } from 'react'
import {
  rankSystemVoices,
  resolveTessVoice,
  SENTENCE_PAUSE,
  speechText,
  splitForSpeech,
  type KokoroStatus,
  type ResolvedVoice,
  type SystemVoice,
  type TessVoiceSettings
} from '../../../shared/tts'
import { api } from '../util'
import { getMicState, setDeaf, subscribeMic } from './controller'

export interface TtsState {
  speaking: boolean
  kokoro: KokoroStatus | null // null until the main process answers
  systemVoices: SystemVoice[]
  // The voice EVANI AI last spoke with, and why it wasn't the chosen one (if it wasn't).
  lastVoice?: string
  lastFallback?: string
}

let state: TtsState = { speaking: false, kokoro: null, systemVoices: [] }
const listeners = new Set<() => void>()

function set(changes: Partial<TtsState>): void {
  state = { ...state, ...changes }
  listeners.forEach((l) => l())
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

export const getTtsState = (): TtsState => state
export const useTtsState = (): TtsState => useSyncExternalStore(subscribe, () => state)
export const isSpeaking = (): boolean => state.speaking

// ---- What's available ----

function readSystemVoices(): void {
  try {
    const voices = speechSynthesis.getVoices().map((v) => ({ name: v.name, lang: v.lang, localService: v.localService, default: v.default }))
    set({ systemVoices: rankSystemVoices(voices) })
  } catch {
    // No speech synthesis in this window.
  }
}

try {
  readSystemVoices()
  speechSynthesis.addEventListener('voiceschanged', readSystemVoices)
} catch {
  // No speech synthesis.
}
api
  .ttsStatus()
  .then((kokoro) => set({ kokoro }))
  .catch(() => set({ kokoro: { ready: false, downloading: false } }))
api.onTtsStatus((kokoro) => set({ kokoro }))

export const resolveVoice = (settings: TessVoiceSettings): ResolvedVoice =>
  resolveTessVoice(settings, { kokoro: state.kokoro, systemVoices: state.systemVoices })

// ---- Playing ----

let generation = 0 // bumped by every speak() and stop(): older playback gives up
let ctx: AudioContext | null = null
let out: GainNode | null = null
const sources = new Set<AudioBufferSourceNode>()
let usedSystem = false
let undeafTimer: ReturnType<typeof setTimeout> | null = null
// After EVANI AI stops, the room still echoes a little: stay deaf this long.
const TAIL_MS = 180

function audioOut(): { ctx: AudioContext; out: GainNode } {
  if (!ctx || ctx.state === 'closed') {
    ctx = new AudioContext({ latencyHint: 'interactive' })
    out = ctx.createGain()
    out.connect(ctx.destination)
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})
  return { ctx, out: out! }
}

function beginSpeaking(): void {
  if (undeafTimer) clearTimeout(undeafTimer)
  undeafTimer = null
  setDeaf(true)
  if (!state.speaking) set({ speaking: true })
}

function endSpeaking(): void {
  if (state.speaking) set({ speaking: false })
  if (undeafTimer) clearTimeout(undeafTimer)
  undeafTimer = setTimeout(() => {
    undeafTimer = null
    if (!state.speaking) setDeaf(false)
  }, TAIL_MS)
}

// Stop talking now (and drop sentences not said yet).
export function stopSpeaking(): void {
  generation++
  for (const s of sources) {
    try {
      s.stop()
    } catch {
      // Already stopped.
    }
  }
  sources.clear()
  if (usedSystem) {
    usedSystem = false
    try {
      speechSynthesis.cancel()
    } catch {
      // No speech synthesis.
    }
  }
  api.ttsCancel().catch(() => {})
  if (state.speaking) endSpeaking()
}

// Dictation takes the microphone: EVANI AI stops talking.
subscribeMic(() => {
  if (getMicState().dictating && state.speaking) stopSpeaking()
})

class PartlySaid extends Error {
  constructor(
    readonly said: number,
    readonly cause: unknown
  ) {
    super((cause as Error)?.message || String(cause))
  }
}

// Kokoro: ask for every sentence at once (the speech process does them in
// order) and play each as it arrives.
async function playKokoro(my: number, chunks: string[], voice: Extract<ResolvedVoice, { provider: 'kokoro' }>): Promise<void> {
  const requests = chunks.map((c) =>
    api.ttsSynth(c, voice.voice.mix, voice.speed).then(
      (value) => ({ value, error: null as unknown }),
      (error) => ({ value: null, error })
    )
  )
  const { ctx, out } = audioOut()
  let at = 0
  let last: Promise<void> = Promise.resolve()
  for (let i = 0; i < chunks.length; i++) {
    const { value, error } = await requests[i]
    if (my !== generation) return
    if (error) throw new PartlySaid(i, error)
    if (!value || !value.samples.length) continue
    const buffer = ctx.createBuffer(1, value.samples.length, value.sampleRate)
    buffer.copyToChannel(value.samples as Float32Array<ArrayBuffer>, 0)
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(out)
    const start = Math.max(ctx.currentTime + 0.02, at)
    source.start(start)
    at = start + buffer.duration + SENTENCE_PAUSE
    sources.add(source)
    last = new Promise<void>((resolve) => {
      source.onended = () => {
        sources.delete(source)
        resolve()
      }
    })
  }
  await last
}

// The computer's voices: one utterance per sentence, queued.
function playSystem(my: number, chunks: string[], voice: Extract<ResolvedVoice, { provider: 'system' }>): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const v = voice.voice && speechSynthesis.getVoices().find((x) => x.name === voice.voice!.name)
      if (!v || !chunks.length) return resolve()
      usedSystem = true
      let left = chunks.length
      let timer: ReturnType<typeof setTimeout> | null = null
      const done = () => {
        if (timer) clearTimeout(timer)
        resolve()
      }
      // Never wait forever (an utterance that never ends).
      const total = chunks.reduce((n, c) => n + c.length, 0)
      timer = setTimeout(done, 3000 + (total * 90) / Math.max(0.5, voice.rate))
      for (const chunk of chunks) {
        const u = new SpeechSynthesisUtterance(chunk)
        u.voice = v
        u.lang = v.lang
        u.rate = voice.rate
        u.pitch = voice.pitch
        u.onend = u.onerror = () => {
          if (--left === 0 || my !== generation) done()
        }
        speechSynthesis.speak(u)
      }
    } catch {
      resolve()
    }
  })
}

// Say something; resolves when it's been said (or straight away if it can't
// be, or if something else interrupts it).
export async function speak(text: string, settings: TessVoiceSettings): Promise<void> {
  const said = speechText(text)
  if (!said || getMicState().dictating) return
  stopSpeaking()
  const my = ++generation
  const chunks = splitForSpeech(said)
  const voice = resolveVoice(settings)
  set({ lastFallback: voice.fallback, lastVoice: voice.provider === 'kokoro' ? `kokoro:${voice.voice.id}` : voice.voice ? `system:${voice.voice.name}` : '' })
  if (voice.provider === 'system' && !voice.voice) return
  beginSpeaking()
  try {
    if (voice.provider === 'kokoro') {
      try {
        await playKokoro(my, chunks, voice)
      } catch (e) {
        // Kokoro failed: the rest with the computer's best voice.
        const said = e instanceof PartlySaid ? e.said : 0
        const fallback = resolveTessVoice({ ...settings, voice: 'system:' }, { kokoro: null, systemVoices: state.systemVoices })
        set({ lastFallback: `Kokoro didn’t answer (${(e as Error).message}); EVANI AI used the computer’s voice.` })
        if (my === generation && fallback.provider === 'system') await playSystem(my, chunks.slice(said), fallback)
      }
    } else {
      await playSystem(my, chunks, voice)
    }
  } finally {
    if (my === generation) endSpeaking()
  }
}

// Keep Kokoro loaded while voice control is on (null: no longer needed), so
// her first reply is quick. Tried again when Kokoro becomes ready.
let warmFor: TessVoiceSettings | null = null
let warmed = ''

export function warmVoice(settings: TessVoiceSettings | null): void {
  warmFor = settings
  if (!settings) {
    if (warmed) api.ttsWarm(null, 1).catch(() => {})
    warmed = ''
  }
  tryWarm()
}

function tryWarm(): void {
  if (!warmFor) return
  const voice = resolveVoice(warmFor)
  if (voice.provider !== 'kokoro') return
  const key = `${voice.voice.id}|${voice.speed}`
  if (key === warmed) return
  warmed = key
  api.ttsWarm(voice.voice.mix, voice.speed).catch(() => {})
}

subscribe(() => {
  if (warmFor && state.kokoro?.ready && !state.kokoro.engineError) tryWarm()
})
