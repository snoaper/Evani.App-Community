// Evani.motion Audio's live decks, the playing half: one song played live from the playhead while
// the rest of the video's sound (the "bed", audioMix.ts buildBed) plays under it, and the preview's
// clock. The song engine runs in song.worker.ts and renders a little ahead; each chunk it sends is
// started at its exact time on the audio clock (a short timer keeps about AHEAD seconds queued, the
// lookahead-scheduling idea), so the song and the timeline never drift. Knob moves go to the
// engine, land on its next block and are recorded there; stop() hands back the take.
// Same shape as createMixPlayer (prepare, play, stop, now, playing, close), so the panel's Play and
// timeline work the same with the decks on.

import type { SongDeckView } from '../../../shared/motionSongEngine'
import type { SongTakeEvent } from '../../../shared/motionSong'
import { songClipSeconds } from '../../../shared/motionAudio'
import { MOTION_SAMPLE_RATE } from '../../../shared/motionTime'
import type { MixSong, MotionMix } from './audioMix'
import type { SongWorkerIn, SongWorkerOut } from './song.worker'

// What start() rejects with when stop() came first (the caller just leaves it).
export const STOPPED = 'The decks were stopped.'

const CHUNK = 1024 // samples per chunk (about 21 ms)
const AHEAD = 0.12 // seconds of song kept queued ahead of what is heard
const TICK_MS = 25
const LEAD_IN = 0.06 // the first chunk starts this far after the clock is set (time to schedule it)
// Knob moves sent at most this often per control (a drag would otherwise fill the take).
const CONTROL_GAP_MS = 30

export interface LiveRun {
  mix: MotionMix // the full mix (its loudness gain and length)
  bed: MotionMix | null // everything but the song, at the mix's gain; null: the song alone
  song: MixSong
  from: number // the timeline moment to start at
  record: boolean // record a new take from here (the saved take stops at this point)
}

export interface SongLive {
  start(run: LiveRun): Promise<void>
  stop(): Promise<SongTakeEvent[] | null>
  control(k: string, v: number): void
  now(): number | null
  playing(): boolean
  view(): SongDeckView | null
  recording(): boolean
  close(): void
}

export function createSongLive(onEnd?: (why: string) => void): SongLive {
  let ctx: AudioContext | null = null
  let worker: Worker | null = null
  let out: GainNode | null = null
  let limiter: DynamicsCompressorNode | null = null
  let bedNode: AudioBufferSourceNode | null = null
  const nodes = new Set<AudioBufferSourceNode>()
  let on = false
  let from = 0
  let startedAt = 0
  let nextTime = 0
  let asked = 0
  let got = 0
  let timer: ReturnType<typeof setInterval> | null = null
  let latest: SongDeckView | null = null
  let rec = false
  let keep: SongTakeEvent[] = []
  let takeWait: ((t: SongTakeEvent[] | null) => void) | null = null
  const lastSent = new Map<string, number>()
  const held = new Map<string, ReturnType<typeof setTimeout>>()
  // Bed buffers, one per mix (pressing Play again doesn't copy the samples again).
  let bedMix: MotionMix | null = null
  let bedBuf: AudioBuffer | null = null

  const context = (): AudioContext => {
    if (!ctx || ctx.state === 'closed') ctx = new AudioContext({ sampleRate: MOTION_SAMPLE_RATE, latencyHint: 'interactive' })
    return ctx
  }

  const ask = (n: number) => {
    if (!worker || n <= 0) return
    asked += n
    const m: SongWorkerIn = { type: 'more', n }
    worker.postMessage(m)
  }

  // Keeps about AHEAD seconds of song asked for or queued.
  const pace = () => {
    if (!on || !ctx) return
    const queued = nextTime - ctx.currentTime + (asked - got) * (CHUNK / MOTION_SAMPLE_RATE)
    if (queued < AHEAD) ask(Math.ceil(((AHEAD - queued) * MOTION_SAMPLE_RATE) / CHUNK))
  }

  const schedule = (L: Float32Array, R: Float32Array) => {
    if (!ctx || !out) return
    const buf = ctx.createBuffer(2, L.length, MOTION_SAMPLE_RATE)
    buf.copyToChannel(L as Float32Array<ArrayBuffer>, 0)
    buf.copyToChannel(R as Float32Array<ArrayBuffer>, 1)
    const n = ctx.createBufferSource()
    n.buffer = buf
    n.connect(out)
    const late = ctx.currentTime - nextTime
    // Running late (the window was busy): the part already due is skipped, so the song stays on the
    // clock instead of falling behind it.
    if (late > 0) {
      if (late < buf.duration) n.start(ctx.currentTime, late)
    } else n.start(nextTime)
    nextTime += L.length / MOTION_SAMPLE_RATE
    nodes.add(n)
    n.onended = () => {
      nodes.delete(n)
      n.disconnect()
    }
  }

  const stopAudio = () => {
    if (timer) clearInterval(timer)
    timer = null
    for (const n of nodes) {
      try {
        n.stop()
      } catch {
        // not started
      }
      n.disconnect()
    }
    nodes.clear()
    if (bedNode) {
      try {
        bedNode.stop()
      } catch {
        // not started
      }
      bedNode.disconnect()
      bedNode = null
    }
    for (const t of held.values()) clearTimeout(t)
    held.clear()
  }

  // A start still waiting for its worker gives up when the worker goes (stopped meanwhile).
  let abort: (() => void) | null = null
  const endWorker = () => {
    worker?.terminate()
    worker = null
    const a = abort
    abort = null
    a?.()
  }

  return {
    async start(run) {
      stopAudio()
      endWorker()
      on = false
      const c = context()
      if (c.state === 'suspended') void c.resume().catch(() => {})
      const sr = MOTION_SAMPLE_RATE
      const s = run.song
      const duration = run.mix.duration
      const at = Math.max(0, Math.min(Number.isFinite(run.from) ? run.from : 0, duration))
      const length = Math.max(1, Math.round(songClipSeconds({ at: s.at, trimStart: s.trimStart }, s.song, duration) * sr))
      const songFrom = Math.round((at - s.at + s.trimStart) * sr)
      const startBlock = Math.max(0, Math.floor(songFrom / 128) * 128)
      // Recording: the saved take plays up to here, the new moves replace the rest.
      keep = run.record ? (s.take ?? []).filter((e) => e.s < startBlock) : []
      rec = run.record
      const take = run.record ? keep : (s.take ?? [])
      if (!limiter) {
        // A safety limiter at the end (the finished mix has its own, exact one).
        limiter = c.createDynamicsCompressor()
        limiter.threshold.value = -1.5
        limiter.knee.value = 0
        limiter.ratio.value = 20
        limiter.attack.value = 0.002
        limiter.release.value = 0.12
        limiter.connect(c.destination)
      }
      out = c.createGain()
      out.gain.value = s.gain * run.mix.gain
      out.connect(limiter)
      const w = new Worker(new URL('./song.worker.ts', import.meta.url), { type: 'module', name: 'evani-motion-decks' })
      worker = w
      asked = got = 0
      const ready = new Promise<void>((resolve, reject) => {
        abort = () => reject(new Error(STOPPED))
        w.onmessage = (e: MessageEvent<SongWorkerOut>) => {
          const d = e.data
          if (worker !== w) return
          if (d.type === 'ready') {
            abort = null
            resolve()
          }
          else if (d.type === 'chunk') {
            got++
            latest = d.view
            schedule(d.L, d.R)
            pace()
          } else if (d.type === 'take') {
            const t = takeWait
            takeWait = null
            t?.(rec ? [...keep, ...d.take] : null)
            endWorker()
          } else if (d.type === 'error') {
            reject(new Error(d.error))
            onEnd?.(`The decks stopped: ${d.error}`)
          }
        }
        w.onerror = (e) => {
          e.preventDefault()
          reject(new Error(e.message || 'The decks couldn’t start.'))
        }
      })
      const msg: SongWorkerIn = { type: 'start', song: s.song, take, samples: s.samples, sampleRate: sr, length, from: songFrom, chunk: CHUNK }
      w.postMessage(msg)
      await ready
      if (worker !== w) return
      // The bed: the rest of the video's sound, from the same moment.
      if (run.bed && !run.bed.silent && run.bed.left.length > 0 && at < duration) {
        if (bedMix !== run.bed || !bedBuf) {
          bedBuf = c.createBuffer(2, run.bed.left.length, sr)
          bedBuf.getChannelData(0).set(run.bed.left)
          bedBuf.getChannelData(1).set(run.bed.right)
          bedMix = run.bed
        }
      } else bedMix = bedBuf = null
      // The audio clock must be running before the start time is taken from it (a waking context
      // holds its time still, then the first chunks would be due at once).
      if (c.state !== 'running') await Promise.race([c.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1500))])
      if (worker !== w) return
      from = at
      startedAt = c.currentTime + LEAD_IN
      nextTime = startedAt
      if (bedBuf) {
        bedNode = c.createBufferSource()
        bedNode.buffer = bedBuf
        bedNode.connect(limiter)
        bedNode.start(startedAt, at)
      }
      on = true
      pace()
      timer = setInterval(pace, TICK_MS)
    },
    stop() {
      const wasOn = on
      on = false
      stopAudio()
      if (!worker || !wasOn) {
        endWorker()
        return Promise.resolve(null)
      }
      const w = worker
      return new Promise<SongTakeEvent[] | null>((resolve) => {
        takeWait = resolve
        const m: SongWorkerIn = { type: 'stop' }
        w.postMessage(m)
        // The worker should answer at once; never leave the caller waiting.
        setTimeout(() => {
          if (takeWait === resolve) {
            takeWait = null
            resolve(null)
            endWorker()
          }
        }, 2000)
      })
    },
    control(k, v) {
      if (!worker || !on) return
      // A drag sends at most one move per control every CONTROL_GAP_MS; the last value always goes.
      const now = performance.now()
      const last = lastSent.get(k) ?? -Infinity
      const send = () => {
        lastSent.set(k, performance.now())
        held.delete(k)
        const m: SongWorkerIn = { type: 'control', k, v }
        worker?.postMessage(m)
      }
      const t = held.get(k)
      if (t) clearTimeout(t)
      if (now - last >= CONTROL_GAP_MS) send()
      else held.set(k, setTimeout(send, CONTROL_GAP_MS - (now - last)))
    },
    now() {
      if (!on || !ctx) return null
      return from + Math.max(0, ctx.currentTime - startedAt)
    },
    playing() {
      return on
    },
    view() {
      return latest
    },
    recording() {
      return on && rec
    },
    close() {
      on = false
      stopAudio()
      endWorker()
      bedMix = bedBuf = null
      limiter = null
      if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
      ctx = null
    }
  }
}
