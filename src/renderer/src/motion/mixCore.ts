// The heavy half of a Motion mix: built-in sounds and composed scores made, every clip mixed, the
// loudness measured and the waveform's peaks. Seconds of work for a five-minute motion, so the
// window runs it in mix.worker.ts (src/renderer/src/motion/audioMix.ts), never on its own thread
// (the owner, 2026-11-01: a large motion froze the app). The same code as before, so Play and the
// export hear exactly the same mix. No DOM here.

import { mix as mixClips, peaks, provideSongSamples, sourceKey, synthClip, type AudioClip, type DuckMeter, type Pcm } from '../../../shared/motionAudio'

export const PEAK_BUCKETS = 1200
const SILENT_DB = -80

export interface MixInput {
  clips: AudioClip[]
  duration: number
  sampleRate: number
  // Sources the stage page made (code sounds, sound files), by sourceKey.
  pageSources: [string, Pcm][]
  // Page sources that failed: their problem text, by sourceKey.
  pageFailed: [string, string][]
  // Evani.motion Audio: the recordings the songs play (sample pack, the motion's .wav files), by load key.
  songSamples?: [string, Pcm][]
  // The live decks' bed (the mix without the song they play): no loudness pass, and the full mix's
  // loudness gain applied instead, so the bed and the live song sit as they do in the finished mix.
  normalize?: boolean
  scale?: number
}

export interface MixOutput {
  left: Float32Array
  right: Float32Array
  lufs: number
  peakDb: number
  problems: string[]
  peaks: Float32Array
  silent: boolean
  // Each ducked sound's gain reduction over time, for the Ducking box's meter.
  ducking: DuckMeter[]
  gain?: number // the loudness gain the mix applied
}

export function finishMix(i: MixInput, parseProblems: string[] = []): MixOutput {
  const { clips, duration, sampleRate: sr } = i
  const problems = [...parseProblems]
  const sources = new Map<string, Pcm>(i.pageSources)
  const pageFailed = new Map<string, string>(i.pageFailed)
  const failed = new Set<string>()
  if (i.songSamples?.length) provideSongSamples(new Map(i.songSamples), sr)
  // In clip order, as before: one source per distinct key, its problem where it first appears.
  for (const clip of clips) {
    const k = sourceKey(clip)
    if (failed.has(k)) continue
    if (clip.score || clip.preset || clip.song) {
      if (sources.has(k)) continue
      const pcm = synthClip(clip, sr, duration)
      if (!pcm) {
        failed.add(k)
        problems.push(clip.score ? `The composed score (sound "${clip.id}") could not be played, so it was left out.` : clip.song ? `The song (sound "${clip.id}") could not be played, so it was left out.` : `Unknown sound preset "${clip.preset}" (sound "${clip.id}"), so it was left out.`)
        continue
      }
      sources.set(k, pcm)
    } else if (pageFailed.has(k)) {
      failed.add(k)
      const why = pageFailed.get(k)!
      if (why) problems.push(why)
    } else if (!sources.has(k)) failed.add(k)
  }
  const usable = clips.filter((c) => !failed.has(sourceKey(c)))
  const out = mixClips({ clips: usable, sources, duration, sampleRate: sr, normalize: i.normalize })
  const scale = i.scale
  if (scale !== undefined && Number.isFinite(scale) && scale !== 1)
    for (let n = 0; n < out.left.length; n++) {
      out.left[n] *= scale
      out.right[n] *= scale
    }
  problems.push(...out.problems)
  const raw = peaks(out.left, out.right, PEAK_BUCKETS)
  let top = 0
  for (const v of raw) if (v > top) top = v
  // Scaled to the loudest bucket so the lane shows the shape of a quiet mix too.
  if (top > 0) for (let n = 0; n < raw.length; n++) raw[n] = Math.min(1, raw[n] / top)
  const silent = usable.length === 0 || !(out.peakDb >= SILENT_DB)
  return { left: out.left, right: out.right, lufs: out.lufs, peakDb: out.peakDb, problems, peaks: raw, silent, ducking: out.ducking, gain: out.gain }
}
