// EVANI AI's neural voice, inside Evani.App's speech process (ttsProcess.ts, an
// Electron utility process, so the window and the main process never wait on
// it and a crash here can't take them down). Kokoro-82M runs on the CPU with
// ONNX Runtime; eSpeak NG (the `phonemizer` package) turns words into sounds.
// Model files come only from the folder it's given (Evani.App's app-data
// folder, filled by the download in Settings > Voice); nothing is fetched.
//
// One request at a time, in order: each is one sentence or so, and comes back
// as 24 kHz samples with Kokoro's padding trimmed. `cancel` drops requests
// that haven't started yet (EVANI AI was interrupted).

import fs from 'node:fs'
import path from 'node:path'
import type * as Ort from 'onnxruntime-node'
import { createKokoro, kokoroVocab, KOKORO_SAMPLE_RATE, type Kokoro, type KokoroVoiceMix, type Phonemize } from '../shared/kokoro'
import { trimSilence } from '../shared/tts'

export type ToSpeech =
  | { type: 'load'; dir: string; model: string; threads: number }
  | { type: 'synth'; id: number; text: string; voice: KokoroVoiceMix; speed: number }
  | { type: 'cancel'; ids: number[] }

export type FromSpeech =
  | { type: 'ready'; ms: number }
  | { type: 'audio'; id: number; samples: Float32Array; sampleRate: number; ms: number }
  | { type: 'error'; id?: number; message: string; fatal?: boolean }

const VOICE_ID = /^[a-z]{2}_[a-z]+$/

export function createSpeechService(deps: {
  post: (m: FromSpeech) => void
  ort: typeof Ort
  phonemize: Phonemize
}) {
  let kokoro: Kokoro | null = null
  let loading: Promise<void> | null = null
  const queue: Extract<ToSpeech, { type: 'synth' }>[] = []
  let working = false

  async function load(m: Extract<ToSpeech, { type: 'load' }>): Promise<void> {
    const t0 = Date.now()
    const file = (rel: string) => {
      const full = path.resolve(m.dir, rel)
      if (!full.startsWith(path.resolve(m.dir) + path.sep)) throw new Error('Bad model path')
      return full
    }
    const session = await deps.ort.InferenceSession.create(file(m.model), {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: Math.max(1, Math.floor(m.threads) || 1),
      interOpNumThreads: 1
    })
    const vocab = kokoroVocab(fs.readFileSync(file('tokenizer.json'), 'utf8'))
    kokoro = createKokoro({
      vocab,
      phonemize: deps.phonemize,
      async loadStyle(id) {
        if (!VOICE_ID.test(id)) throw new Error(`Unknown voice ${id}`)
        const b = fs.readFileSync(file(`voices/${id}.bin`))
        return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
      },
      async run(ids, style, speed) {
        const out = await session.run({
          input_ids: new deps.ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
          style: new deps.ort.Tensor('float32', style, [1, style.length]),
          speed: new deps.ort.Tensor('float32', new Float32Array([speed]), [1])
        })
        return out.waveform.data as Float32Array
      }
    })
    deps.post({ type: 'ready', ms: Date.now() - t0 })
  }

  async function work(): Promise<void> {
    if (working) return
    working = true
    try {
      while (queue.length) {
        const job = queue.shift()!
        const t0 = Date.now()
        try {
          await loading
          if (!kokoro) throw new Error('The voice model isn’t loaded.')
          const raw = await kokoro.generate(job.text, job.voice, job.speed)
          const samples = trimSilence(raw, KOKORO_SAMPLE_RATE)
          deps.post({ type: 'audio', id: job.id, samples, sampleRate: KOKORO_SAMPLE_RATE, ms: Date.now() - t0 })
        } catch (e) {
          deps.post({ type: 'error', id: job.id, message: (e as Error)?.message || String(e) })
        }
      }
    } finally {
      working = false
    }
  }

  return {
    handle(m: ToSpeech): void {
      switch (m.type) {
        case 'load':
          loading = load(m).catch((e) => {
            kokoro = null
            deps.post({ type: 'error', message: (e as Error)?.message || String(e), fatal: true })
          })
          return
        case 'synth':
          queue.push({ ...m, text: String(m.text).slice(0, 2000), speed: Math.min(2, Math.max(0.5, Number(m.speed) || 1)) })
          void work()
          return
        case 'cancel': {
          const drop = new Set(m.ids)
          for (let i = queue.length - 1; i >= 0; i--) if (drop.has(queue[i].id)) queue.splice(i, 1)
          return
        }
      }
    }
  }
}
