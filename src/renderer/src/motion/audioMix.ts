// The Motion tab's sound: every clip in motion.json fetched once (built-in presets made here, code
// sounds and sound files from the stage page), mixed by src/shared/motionAudio.ts, and played from
// the playhead by the visible panel. The mix is cached per version, so Play and Export share it.

import { decodeWav, parseAudioClips, sourceKey, type AudioClip, type DuckMeter, type Pcm } from '../../../shared/motionAudio'
import { parseSong, parseTake, songSampleKeys, type MotionSong, type SongTakeEvent } from '../../../shared/motionSong'
import type { MotionManifest } from '../../../shared/motion'
import { MOTION_SAMPLE_RATE } from '../../../shared/motionTime'
import { STAGE_CLOSED, type StageClient } from './stageClient'
import { finishMix, type MixInput, type MixOutput } from './mixCore'

export interface MotionMix {
  left: Float32Array
  right: Float32Array
  sampleRate: number
  duration: number
  lufs: number
  peakDb: number
  problems: string[]
  clips: AudioClip[]
  peaks: Float32Array // 1200 buckets over the duration, 0..1
  silent: boolean
  ducking: DuckMeter[] // each ducked sound's gain reduction (the Ducking box's meter)
  // Evani.motion Audio songs in this mix, checked, with their recordings (the live decks play them).
  songs: MixSong[]
  gain: number // the loudness gain the mix applied (the live decks play their bed and song at it)
}

export interface MixSong {
  id: string
  song: MotionSong
  take?: SongTakeEvent[]
  at: number
  trimStart: number
  gain: number
  src?: string // the module it was built by
  samples: [string, Pcm][]
}

// Sample-pack recordings, decoded once per window (the pack never changes while the app runs).
const packCache = new Map<string, Promise<Pcm | null>>()

// A song's recordings: pack files through the page's server, the motion's own .wav files through
// the page; decoded by our own WAV reader (the same bits on every PC).
async function songRecordings(song: MotionSong, stage: StageClient, problems: string[], id: string): Promise<[string, Pcm][]> {
  const out: [string, Pcm][] = []
  for (const key of songSampleKeys(song)) {
    const pack = key.startsWith('pack:')
    const load = async (): Promise<Pcm | null> => {
      try {
        return decodeWav(await stage.bytes(pack ? { pack: key.slice(5) } : { src: key.slice(4) }))
      } catch (e) {
        if (errText(e) === STAGE_CLOSED) throw e
        return null
      }
    }
    let p = pack ? packCache.get(key) : undefined
    if (!p) {
      p = load()
      if (pack) {
        packCache.set(key, p)
        p.then((x) => x || packCache.delete(key), () => packCache.delete(key))
      }
    }
    const pcm = await p
    if (pcm) out.push([key, pcm])
    else problems.push(`Song "${id}": the recording ${pack ? key.slice(5) : key.slice(4)} couldn’t be read (it must be a .wav file), so its notes are silent.`)
  }
  return out
}

const CACHE_SIZE = 4

// Promises, so two callers asking for the same version at once share one mix.
const cache = new Map<string, Promise<MotionMix>>()

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

// A place in the computer queue for making the sound (the panel's Play; an export has its own):
// resolves with how to give it back, or rejects when the queue took it out.
export type MixSlot = () => Promise<() => void>

export async function buildMix(key: string, manifest: MotionManifest, stage: StageClient, retried = false, slot?: MixSlot): Promise<MotionMix> {
  const hit = cache.get(key)
  if (hit) {
    // Most recently used goes last, so the oldest is the first one dropped.
    cache.delete(key)
    cache.set(key, hit)
    // Another caller's page closed while it was mixing: make it again here, with this page.
    return retried ? hit : hit.catch((e) => (errText(e) === STAGE_CLOSED ? buildMix(key, manifest, stage, true, slot) : Promise.reject(e)))
  }
  const p = makeMix(manifest, stage, slot)
  cache.set(key, p)
  while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value as string)
  // A failed mix isn't kept: the next try starts over.
  p.catch(() => {
    if (cache.get(key) === p) cache.delete(key)
  })
  return p
}

// Whether a mix of this manifest is already made (or being made): Play then needs no queue place.
export const mixCached = (key: string): boolean => cache.has(key)

// The live decks' bed: everything in the mix except the song they play live, at the full mix's
// loudness gain (no loudness pass of its own), so the bed plus the live song sounds like the mix.
// One kept at a time (the decks play one song).
let bedCache: { key: string; p: Promise<MotionMix> } | null = null
export function buildBed(key: string, manifest: MotionManifest, stage: StageClient, songId: string, gain: number, slot?: MixSlot): Promise<MotionMix> {
  const k = `${key}|bed:${songId}|${gain}`
  if (bedCache && bedCache.key === k) return bedCache.p
  const p = makeMix(manifest, stage, slot, { without: songId, normalize: false, scale: gain })
  bedCache = { key: k, p }
  p.catch(() => {
    if (bedCache?.p === p) bedCache = null
  })
  return p
}

interface MixOptions {
  without?: string // a clip id left out
  normalize?: boolean
  scale?: number
}

async function makeMix(manifest: MotionManifest, stage: StageClient, slot?: MixSlot, opts: MixOptions = {}): Promise<MotionMix> {
  const sr = MOTION_SAMPLE_RATE
  const duration = manifest.duration
  const parsed = parseAudioClips(manifest.audio)
  if (opts.without) parsed.clips = parsed.clips.filter((c) => c.id !== opts.without)
  const songProblems: string[] = []
  const songs: MixSong[] = []
  const songSamples = new Map<string, Pcm>()
  // Evani.motion Audio songs written as modules: the page builds each, it is checked here, and the
  // clip carries the checked song from then on (a broken one: the preset plays, or it is left out).
  const clips: AudioClip[] = []
  for (const clip of parsed.clips) {
    if (!clip.songSrc || clip.score) {
      clips.push(clip)
      continue
    }
    const { songSrc, ...rest } = clip
    let why = ''
    try {
      const r = parseSong(await stage.song(songSrc))
      if (r.ok) {
        const takeProblems: string[] = []
        const take = clip.take ? parseTake(clip.take, r.song, `Sound "${clip.id}"`, takeProblems) : undefined
        songProblems.push(...takeProblems)
        clips.push({ ...rest, song: r.song, ...(take && take.length ? { take } : { take: undefined }) })
        continue
      }
      why = r.problems.join(' ')
    } catch (e) {
      if (errText(e) === STAGE_CLOSED) throw e
      why = errText(e)
    }
    songProblems.push(`Sound "${clip.id}": the song in ${songSrc} can’t be played${clip.preset ? ', so the picked style plays instead' : ', so it was left out'}. ${why}`)
    if (clip.preset || clip.src || clip.sound) clips.push({ ...rest, take: undefined })
  }
  for (const clip of clips) {
    if (!clip.song || clip.score || clip.src || clip.sound) continue
    const samples = await songRecordings(clip.song, stage, songProblems, clip.id)
    for (const [k, p] of samples) songSamples.set(k, p)
    const from = parsed.clips.find((c) => c.id === clip.id)?.songSrc
    songs.push({ id: clip.id, song: clip.song, take: clip.take, at: clip.at, trimStart: clip.trimStart, gain: clip.gain, ...(from ? { src: from } : {}), samples })
  }
  const pageSources = new Map<string, Pcm>()
  const pageFailed = new Map<string, string>()
  // The stage page makes code sounds and decodes sound files, one after another (it answers in
  // order anyway); built-in sounds and scores are made with the mix, in the background worker.
  for (const clip of clips) {
    const k = sourceKey(clip)
    if (pageSources.has(k) || pageFailed.has(k) || clip.score || clip.preset || clip.song) continue
    try {
      if (clip.sound) pageSources.set(k, await stage.sound(clip.sound, sr, duration))
      else if (clip.src) pageSources.set(k, await stage.decode(clip.src, sr))
      else pageFailed.set(k, '')
    } catch (e) {
      // The page closed mid-mix (another version, the tab shut): the mix would be missing sounds,
      // so it fails instead and isn't kept (the next Play or export makes it again).
      if (errText(e) === STAGE_CLOSED) throw e
      pageFailed.set(k, `Sound "${clip.id}" was left out: ${errText(e)}`)
    }
  }
  const input: MixInput = { clips, duration, sampleRate: sr, pageSources: [...pageSources], pageFailed: [...pageFailed], songSamples: [...songSamples], ...(opts.normalize === false ? { normalize: false } : {}), ...(opts.scale !== undefined ? { scale: opts.scale } : {}) }
  const release = slot ? await slot() : null
  let out: MixOutput
  try {
    out = await inWorker(input, [...parsed.problems, ...songProblems])
  } finally {
    release?.()
  }
  return { left: out.left, right: out.right, sampleRate: sr, duration, lufs: out.lufs, peakDb: out.peakDb, problems: out.problems, clips, peaks: out.peaks, silent: out.silent, ducking: out.ducking ?? [], songs, gain: out.gain ?? 1 }
}

// finishMix in a background worker (mix.worker.ts), so the window keeps drawing and answering
// while a long motion's sound is made. The samples are handed over (not copied) only once the
// worker has said it runs; where none can start, the mix is made here as before.
function inWorker(input: MixInput, problems: string[]): Promise<MixOutput> {
  let worker: Worker
  try {
    worker = new Worker(new URL('./mix.worker.ts', import.meta.url), { type: 'module', name: 'evani-motion-mix' })
  } catch {
    return Promise.resolve(finishMix(input, problems))
  }
  const buffers = new Set<ArrayBuffer>()
  for (const [, pcm] of input.pageSources) for (const ch of pcm.channels) if (ch.buffer instanceof ArrayBuffer) buffers.add(ch.buffer)
  return new Promise<MixOutput>((resolve, reject) => {
    let sent = false
    const done = () => worker.terminate()
    const here = () => {
      done()
      try {
        resolve(finishMix(input, problems))
      } catch (e) {
        reject(e)
      }
    }
    worker.onmessage = (e: MessageEvent<{ ready: true } | { ok: true; out: MixOutput } | { ok: false; error: string }>) => {
      const d = e.data
      if ('ready' in d) {
        try {
          worker.postMessage({ input, problems }, [...buffers])
          sent = true
        } catch {
          here()
        }
        return
      }
      done()
      if (d.ok) resolve(d.out)
      else reject(new Error(d.error))
    }
    worker.onerror = (e) => {
      e.preventDefault()
      if (!sent) return here()
      done()
      reject(new Error(e.message || 'The sound couldn’t be made.'))
    }
  })
}

// Plays a mix from a moment and runs the preview clock. The AudioContext is made on the first
// play(), which always follows the user pressing Play (never before a gesture).
// Samples copied into the player's buffer per step of prepare(): a few milliseconds each.
const COPY_STEP = 1 << 20

// How long Play waits for a new or sleeping audio output to start running (the decks wait as long).
const WAKE_MS = 1500

export function createMixPlayer(): {
  prepare(mix: MotionMix): Promise<void>
  // The audio output running: true once it runs, false if it doesn't within WAKE_MS (a suspended
  // context's clock stands still, so the picture then plays without sound instead of waiting).
  wake(): Promise<boolean>
  play(mix: MotionMix, fromT: number): void
  stop(): void
  now(): number | null
  playing(): boolean
  close(): void
} {
  let ctx: AudioContext | null = null
  let node: AudioBufferSourceNode | null = null
  let on = false
  let from = 0
  let startedAt = 0
  // One buffer per mix, so pressing Play again doesn't copy the samples again.
  let lastMix: MotionMix | null = null
  let lastBuffer: AudioBuffer | null = null

  const stopNode = () => {
    if (!node) return
    try {
      node.stop()
    } catch {
      // never started (a silent mix or a start past the end)
    }
    node.disconnect()
    node = null
  }

  const context = (): AudioContext => {
    if (!ctx || ctx.state === 'closed') ctx = new AudioContext({ sampleRate: MOTION_SAMPLE_RATE })
    return ctx
  }

  return {
    // The mix into the player's own buffer, a piece at a time with a break between (a five-minute
    // mix is over 100 MB of samples: one copy held the window for a quarter of a second).
    async prepare(mix) {
      if (mix.silent || mix.left.length === 0 || (lastMix === mix && lastBuffer)) return
      const c = context()
      const buf = c.createBuffer(2, mix.left.length, mix.sampleRate)
      for (let at = 0; at < mix.left.length; at += COPY_STEP) {
        buf.copyToChannel(mix.left.subarray(at, at + COPY_STEP) as Float32Array<ArrayBuffer>, 0, at)
        buf.copyToChannel(mix.right.subarray(at, at + COPY_STEP) as Float32Array<ArrayBuffer>, 1, at)
        await new Promise<void>((r) => setTimeout(r, 0))
      }
      lastMix = mix
      lastBuffer = buf
    },
    async wake() {
      const c = context()
      if (c.state !== 'running') await Promise.race([c.resume().catch(() => {}), new Promise((r) => setTimeout(r, WAKE_MS))])
      return ctx === c && c.state === 'running'
    },
    play(mix, fromT) {
      stopNode()
      context()
      if (!ctx) return
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
      const at = Math.max(0, Math.min(Number.isFinite(fromT) ? fromT : 0, mix.duration))
      if (!mix.silent && at < mix.duration && mix.left.length > 0) {
        if (lastMix !== mix || !lastBuffer) {
          const buf = ctx.createBuffer(2, mix.left.length, mix.sampleRate)
          buf.getChannelData(0).set(mix.left)
          buf.getChannelData(1).set(mix.right)
          lastMix = mix
          lastBuffer = buf
        }
        node = ctx.createBufferSource()
        node.buffer = lastBuffer
        node.connect(ctx.destination)
        node.start(0, at)
      }
      // A silent mix plays nothing but still runs the clock.
      from = at
      startedAt = ctx.currentTime
      on = true
    },
    stop() {
      stopNode()
      on = false
    },
    now() {
      if (!on || !ctx) return null
      return from + Math.max(0, ctx.currentTime - startedAt)
    },
    playing() {
      return on
    },
    close() {
      stopNode()
      on = false
      lastMix = null
      lastBuffer = null
      if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
      ctx = null
    }
  }
}
