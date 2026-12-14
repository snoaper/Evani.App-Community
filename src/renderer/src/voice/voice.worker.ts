// The speech worker: runs the listening loop (src/shared/voiceEngine.ts) with
// Silero VAD and Whisper in WebAssembly, off the page's thread. Audio comes
// straight from the capture worklet through a port and never leaves this
// worker. Model files come from the app-data folder through the page
// (window.api.voiceFile), never from the network; the WebAssembly runtime is
// bundled with Evani.App.

import * as tf from '@huggingface/transformers'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url'
import { createVoiceEngine, type EngineEvent, type EngineMode, type VoiceEngine } from '../../../shared/voiceEngine'
import { loadVad, loadWhisper, type Transcriber, type Vad } from '../../../shared/voiceModels'
import { endOfCommand, findWake, stripWake, VAD_MODEL, VOICE_MODELS, wakeVeto, withoutWakeName, type VoiceModelId } from '../../../shared/voice'
import { createDictation, type Dictation, type DictationEvent, type DictationOptions } from '../../../shared/dictation'
import type { AudioChunk } from './capture.worklet'

export type ToWorker =
  | { type: 'init'; model: VoiceModelId; prompt: string }
  | { type: 'audio'; port: MessagePort }
  | { type: 'mode'; mode: EngineMode }
  | { type: 'deaf'; on: boolean }
  | { type: 'prompt'; text: string }
  | { type: 'aliases'; list: string[] } // your own spellings of the name (Teach EVANI AI your voice)
  | { type: 'toggle' }
  | { type: 'finish' }
  | { type: 'cancel' }
  // The answer window: listen for the reply to EVANI AI's question (no wake phrase).
  | { type: 'answer'; id: number; waitMs: number }
  | { type: 'answerStop'; id: number }
  | { type: 'file'; id: number; data: Uint8Array | null }
  // Dictation (the message boxes' microphone button): EVANI AI is on hold meanwhile.
  // session: the capture gate's (capture.worklet.ts): the sound since the press is already on its way.
  | { type: 'dictate'; prompt: string; options?: DictationOptions; session?: number }
  | { type: 'dictateStop' }
  | { type: 'dictateCancel' }

export type FromWorker =
  | { type: 'loading'; text: string }
  | { type: 'ready' }
  | { type: 'event'; event: EngineEvent }
  | { type: 'file'; id: number; path: string }
  | { type: 'error'; message: string; fatal?: boolean }
  | { type: 'dictation'; event: DictationEvent }

const scope = self as unknown as { postMessage(m: FromWorker): void; onmessage: ((e: MessageEvent<ToWorker>) => void) | null }
const post = (m: FromWorker) => scope.postMessage(m)

// ---- Model files, through the page ----

const ROOT = 'vibedeck-voice/'
let nextId = 1
const waiting = new Map<number, (data: Uint8Array | null) => void>()

function requestFile(path: string): Promise<Uint8Array | null> {
  const id = nextId++
  post({ type: 'file', id, path })
  return new Promise((resolve) => waiting.set(id, resolve))
}

tf.env.allowRemoteModels = false
tf.env.allowLocalModels = true
tf.env.localModelPath = ROOT
tf.env.useBrowserCache = false
tf.env.useWasmCache = false
tf.env.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  const rel = url.startsWith(ROOT) ? url.slice(ROOT.length) : url.includes(`/${ROOT}`) ? url.slice(url.indexOf(`/${ROOT}`) + ROOT.length + 1) : null
  // Anything else would be the network: never.
  if (rel === null) return new Response(null, { status: 404, statusText: 'Not available offline' })
  const data = await requestFile(rel.replace(/^\/+/, ''))
  if (!data) return new Response(null, { status: 404, statusText: 'Not found' })
  return new Response(data as BodyInit, { status: 200, headers: { 'content-length': String(data.byteLength) } })
}) as typeof fetch
const onnx = tf.env.backends.onnx as any
onnx.wasm.wasmPaths = { wasm: wasmUrl }
onnx.wasm.numThreads = 1 // no SharedArrayBuffer in the app's page
onnx.wasm.proxy = false

// ---- The engine ----

let engine: VoiceEngine | null = null
let asr: Transcriber | null = null
let vad: Vad | null = null
let tessPrompt = ''
let wakeAliases: string[] = []

// One transcription at a time, each with its own prompt (EVANI AI's, or dictation's).
let asrChain: Promise<unknown> = Promise.resolve()
let asrPrompt: string | null = null
function transcribeWith(prompt: () => string, audio: Float32Array): Promise<string> {
  const run = asrChain.then(async () => {
    const p = prompt()
    if (p !== asrPrompt) {
      asr!.setPrompt(p)
      asrPrompt = p
    }
    return asr!.transcribe(audio)
  })
  asrChain = run.catch(() => {})
  return run
}

async function init(model: VoiceModelId, prompt: string): Promise<void> {
  const info = VOICE_MODELS[model]
  post({ type: 'loading', text: 'Loading the voice activity detector…' })
  vad = await loadVad(tf, VAD_MODEL, 'wasm')
  post({ type: 'loading', text: `Loading ${info.label.split(':')[0]}…` })
  asr = await loadWhisper(tf, info, 'wasm')
  if (!tessPrompt) tessPrompt = prompt // (EVANI AI may have sent hers while loading)
  // Warm up once, so the first "Hey Evani" isn't slow.
  await asr.transcribe(new Float32Array(16000))
  engine = createVoiceEngine({
    vad: (frame) => vad!.prob(frame),
    transcribe: (audio) => transcribeWith(() => tessPrompt, audio),
    findWake: (text) => findWake(text, wakeAliases),
    // Second look: without the name in the prompt, is it "Hey Evan" after all?
    confirmWake: async (audio) => !wakeVeto(await transcribeWith(() => withoutWakeName(tessPrompt), audio), wakeAliases),
    stripWake: (text, relaxed) => stripWake(text, relaxed, wakeAliases),
    endOfCommand,
    emit: (event) => post({ type: 'event', event })
  })
  post({ type: 'ready' })
}

// ---- Dictation ----
// While it runs, the listening loop still gets the audio but listens for
// nothing (mode off); what EVANI AI asks for meanwhile is applied afterwards.

let dictation: Dictation | null = null
let tessMode: EngineMode = 'off'

// The newest sound of the open gate session, so a dictation that starts a moment after its own
// sound began arriving still gets it from the press on (the two arrive by different routes). Only
// sound from an open gate ever comes here: never anything from standby (capture.worklet.ts).
const BACKLOG_CHUNKS = 15 // 1.5 s
let backlog: AudioChunk[] = []

function startDictation(prompt: string, options?: DictationOptions, gateSession?: number): void {
  const emit = (event: DictationEvent) => post({ type: 'dictation', event })
  if (!asr || !vad || !engine) return emit({ type: 'error', message: 'The speech model isn’t loaded yet.' })
  if (dictation) return emit({ type: 'error', message: 'Already dictating.' })
  // EVANI AI waiting for an answer gives way to dictation; a command doesn't.
  if (engine.capturing() && !engine.answering()) return emit({ type: 'error', message: 'EVANI AI is listening to a command.' })
  tessMode = engine.getMode()
  engine.stopAnswer(undefined, 'dictation')
  engine.setMode('off')
  vad.reset()
  const session = createDictation(
    {
      vad: (frame) => vad!.prob(frame),
      transcribe: (audio, text) => transcribeWith(() => text, audio),
      emit: (event) => {
        if (dictation !== session) return
        if (event.type === 'result' || event.type === 'empty' || event.type === 'cancelled' || (event.type === 'error' && !session.active())) {
          dictation = null
          vad?.reset()
          engine?.setMode(tessMode)
        }
        emit(event)
      }
    },
    prompt,
    options
  )
  dictation = session
  const mine = gateSession === undefined ? [] : backlog.filter((c) => c.s === gateSession)
  backlog = []
  for (const c of mine) session.push(c.d)
}

scope.onmessage = (e) => {
  const m = e.data
  switch (m.type) {
    case 'dictate':
      startDictation(m.prompt, m.options, m.session)
      return
    case 'dictateStop':
      dictation?.stop()
      return
    case 'dictateCancel':
      dictation?.cancel()
      return
    case 'init':
      init(m.model, m.prompt).catch((err) => post({ type: 'error', message: `Couldn't load the voice model: ${err?.message ?? err}`, fatal: true }))
      return
    case 'audio':
      m.port.onmessage = (a: MessageEvent<AudioChunk>) => {
        const c = a.data
        if (dictation) dictation.push(c.d)
        else {
          backlog.push(c)
          if (backlog.length > BACKLOG_CHUNKS) backlog.shift()
        }
        engine?.push(c.d)
      }
      return
    case 'file':
      waiting.get(m.id)?.(m.data)
      waiting.delete(m.id)
      return
    case 'prompt':
      tessPrompt = m.text
      return
    case 'aliases':
      wakeAliases = m.list
      return
    case 'mode':
      if (dictation) {
        tessMode = m.mode // applied when dictation ends
        return
      }
      if (m.mode === 'off') vad?.reset()
      engine?.setMode(m.mode)
      return
    case 'deaf':
      engine?.setDeaf(m.on)
      return
    case 'toggle':
      if (!dictation) engine?.toggleCommand() // push-to-talk is on hold while dictating
      return
    case 'finish':
      engine?.finishCommand()
      return
    case 'cancel':
      engine?.cancel()
      return
    case 'answer':
      // Dictation has the microphone (or nothing is loaded yet): no window.
      if (dictation || !engine) post({ type: 'event', event: { type: 'cancelled', why: dictation ? 'dictation' : 'timeout', answer: m.id } })
      else engine.listenForAnswer(m.id, m.waitMs)
      return
    case 'answerStop':
      engine?.stopAnswer(m.id)
      return
  }
}
