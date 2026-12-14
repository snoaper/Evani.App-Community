// Audio for the Motion tab: the motion.json "audio" list, the built-in synth presets, composed scores
// (renderScore; the format is shared/motionScore.ts), and the
// offline mixer that turns clips into one 48 kHz stereo track for the preview and every export.
// Pure and deterministic: no DOM, no Electron, no Math.random, no wall clock. The same clips and
// sources always give the same samples, so a preview, an MP4 and a WebM sound identical.
// The synth ideas (kick, clap, hat, bass, pad, lead, risers, impacts, the comb reverb) come from
// marketing/videos/src/music.mjs. tests/motionAudio.test.mjs.
//
// Mix order: resample every source to the mix rate (Kaiser-windowed sinc), place each clip at
// round(at * sampleRate), apply trims, loop/until, fades (equal-power quarter-sine curves),
// sidechain ducking (shared/motionDucking.ts: a key sound, e.g. the voice, lowers its targets, e.g.
// the music; an old music clip's "duck" level is its "span" preset, the same samples as before),
// sum, then (normalize on, the default)
// set the loudness to -14 LUFS integrated (ITU-R BS.1770-4: K-weighting, 400 ms blocks, absolute
// and relative gates) and run a deterministic look-ahead peak limiter so no sample is above -1 dBFS.

import { MOTION_SAMPLE_RATE } from './motionTime'
import { keyLevel, keyMatches, legacyDuck, meterBuckets, parseDucking, reductionCurve, spanEnvelope, type DuckSettings } from './motionDucking'
import { parseScore, scoreArrangement, scoreBarSeconds, scoreKey, SCORE_MAX_SECONDS, type MotionScore, type ScoreHit, type ScorePattern } from './motionScore'
import { parseSong, parseTake, songKey, songSampleKeys, type MotionSong, type SongTakeEvent } from './motionSong'
import { renderSong, songRenderSeconds } from './motionSongEngine'

export type AudioKind = 'music' | 'voice' | 'sfx'

export interface AudioClip {
  id: string
  kind: AudioKind
  src?: string
  preset?: string
  sound?: string
  at: number
  gain: number
  fadeIn: number
  fadeOut: number
  trimStart: number
  trimEnd?: number
  loop: boolean
  until?: number
  duck: number // old motions: the music level while a voice plays (1: off); "ducking" replaces it
  // Sidechain ducking: this clip is a target, lowered while its key plays (shared/motionDucking.ts).
  ducking?: DuckSettings
  bpm?: number
  // Music presets only: which variant of the style (key, mode, chords, patterns). Unset keeps the
  // style's original loop, so motions saved before variants existed sound exactly as they did.
  seed?: number
  // Music only: a score the Motion AI composed for this video (shared/motionScore.ts), played by
  // renderScore. A preset beside it is the fallback that plays when the score can't be used.
  score?: MotionScore
  // Evani.motion Audio: a song (shared/motionSong.ts) written inline, or a module in the folder that
  // builds one (songSrc, resolved by the stage page into song before mixing), and a saved live take.
  song?: MotionSong
  songSrc?: string
  take?: SongTakeEvent[]
}

export interface Pcm {
  sampleRate: number
  channels: Float32Array[]
}

export const TARGET_LUFS = -14
// The limiter ceiling sits a hair under -1 dBFS so 16-bit rounding can never push a sample over.
export const PEAK_CEILING_DB = -1.05
const CEILING = Math.pow(10, PEAK_CEILING_DB / 20)
// Never boost a quiet mix by more than this (a lone tick in a silent video stays a tick).
const MAX_NORMALIZE_GAIN_DB = 30
const MAX_CLIPS = 200

// ---------- presets ----------

export const PRESETS: { name: string; kind: AudioKind; label: string }[] = [
  { name: 'pop', kind: 'sfx', label: 'Pop' },
  { name: 'click', kind: 'sfx', label: 'Click' },
  { name: 'tick', kind: 'sfx', label: 'Tick' },
  { name: 'whoosh', kind: 'sfx', label: 'Whoosh' },
  { name: 'swoosh', kind: 'sfx', label: 'Quick swoosh' },
  { name: 'riser', kind: 'sfx', label: 'Riser (build-up)' },
  { name: 'impact', kind: 'sfx', label: 'Impact (hit)' },
  { name: 'boom', kind: 'sfx', label: 'Boom (deep hit)' },
  { name: 'ding', kind: 'sfx', label: 'Ding (bell)' },
  { name: 'chime', kind: 'sfx', label: 'Chime (sparkly bells)' },
  { name: 'bass-drop', kind: 'sfx', label: 'Bass drop' },
  { name: 'shimmer', kind: 'sfx', label: 'Shimmer' },
  { name: 'upbeat', kind: 'music', label: 'Upbeat groove' },
  { name: 'chill', kind: 'music', label: 'Chill groove' },
  { name: 'cinematic', kind: 'music', label: 'Cinematic' },
  { name: 'pulse', kind: 'music', label: 'Driving pulse' },
  { name: 'lofi', kind: 'music', label: 'Lo-fi beat' },
  { name: 'ambient', kind: 'music', label: 'Ambient calm' },
  { name: 'bright', kind: 'music', label: 'Bright and clean' },
  { name: 'tension', kind: 'music', label: 'Tension (dark, suspense)' },
  { name: 'playful', kind: 'music', label: 'Playful bounce' },
  { name: 'retro', kind: 'music', label: 'Retro synthwave' },
  { name: 'hype', kind: 'music', label: 'Hype (high energy)' },
  { name: 'gentle', kind: 'music', label: 'Gentle and warm' }
]

const PRESET_KIND = new Map(PRESETS.map((p) => [p.name, p.kind]))
const MUSIC_NAMES: readonly string[] = PRESETS.filter((p) => p.kind === 'music').map((p) => p.name)
const DEFAULT_BPM: Record<string, number> = {
  upbeat: 120, chill: 88, cinematic: 90, pulse: 124,
  lofi: 78, ambient: 68, bright: 108, tension: 84, playful: 118, retro: 104, hype: 132, gentle: 80
}
const MAX_SEED = 4294967295
const MIN_BPM = 60
const MAX_BPM = 200

const isMusicPreset = (name: string | undefined): boolean => !!name && PRESET_KIND.get(name) === 'music'
const presetBpm = (name: string, bpm: number | undefined): number =>
  Math.round(clamp(Number.isFinite(bpm) ? (bpm as number) : DEFAULT_BPM[name] ?? 120, MIN_BPM, MAX_BPM))

// ---------- parsing motion.json "audio" ----------

const AUDIO_EXT = /\.(wav|mp3|ogg|oga|m4a|aac|flac|webm|opus)$/i
const SOUND_NAME = /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,63}$/

export function parseAudioClips(raw: unknown): { clips: AudioClip[]; problems: string[] } {
  const clips: AudioClip[] = []
  const problems: string[] = []
  if (raw === undefined || raw === null) return { clips, problems }
  if (!Array.isArray(raw)) {
    problems.push('The "audio" part of motion.json should be a list of sounds, so no sound was used.')
    return { clips, problems }
  }
  if (raw.length > MAX_CLIPS) problems.push(`There are ${raw.length} sounds; only the first ${MAX_CLIPS} are used.`)
  const used = new Set<string>()
  raw.slice(0, MAX_CLIPS).forEach((entry, idx) => {
    const n = idx + 1
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`Sound ${n} isn't written as a sound (it needs a start time and a file, preset or code sound), so it was left out.`)
      return
    }
    const e = entry as Record<string, unknown>
    let name = `Sound ${n}`
    let id = typeof e.id === 'string' && e.id.trim() ? e.id.trim().slice(0, 64) : `sound${n}`
    if (typeof e.id === 'string' && e.id.trim()) name = `Sound ${n} ("${id}")`
    if (used.has(id)) {
      let k = 2
      while (used.has(`${id}-${k}`)) k++
      problems.push(`${name} uses a name another sound already has; it was renamed "${id}-${k}".`)
      id = `${id}-${k}`
    }

    const hasSrc = e.src !== undefined && e.src !== null && e.src !== ''
    const hasPreset = e.preset !== undefined && e.preset !== null && e.preset !== ''
    const hasSound = e.sound !== undefined && e.sound !== null && e.sound !== ''
    const hasScore = e.score !== undefined && e.score !== null
    const hasSong = e.song !== undefined && e.song !== null && e.song !== ''
    if (!hasSrc && !hasPreset && !hasSound && !hasScore && !hasSong) {
      problems.push(`${name} has no file, preset or code sound, so it was left out.`)
      return
    }
    if ([hasSrc, hasPreset, hasSound].filter(Boolean).length > 1) {
      const kept = hasSrc ? 'the file' : 'the preset'
      problems.push(`${name} has more than one of a file, a preset and a code sound; only ${kept} is used.`)
    }

    let src: string | undefined
    let preset: string | undefined
    let sound: string | undefined
    if (hasSrc) {
      const p = typeof e.src === 'string' ? cleanSrc(e.src) : null
      if (!p) {
        problems.push(`${name} points to a file that can't be used ("${String(e.src).slice(0, 80)}"): it must be an audio file inside the motion folder, so it was left out.`)
        return
      }
      if (!AUDIO_EXT.test(p)) {
        problems.push(`${name} points to "${p}", which isn't an audio file this tab can play (wav, mp3, ogg, m4a, flac or webm), so it was left out.`)
        return
      }
      src = p
    } else if (hasPreset) {
      const p = typeof e.preset === 'string' ? e.preset.trim().toLowerCase() : ''
      if (!PRESET_KIND.has(p)) {
        problems.push(`${name} asks for the preset "${String(e.preset).slice(0, 40)}", which doesn't exist, so it was left out. The presets are: ${PRESETS.map((x) => x.name).join(', ')}.`)
        return
      }
      preset = p
    } else if (hasSound) {
      const s = typeof e.sound === 'string' ? e.sound.trim() : ''
      if (!SOUND_NAME.test(s)) {
        problems.push(`${name} names a code sound that can't be used ("${String(e.sound).slice(0, 40)}"), so it was left out.`)
        return
      }
      sound = s
    }

    let kind: AudioKind
    if (e.kind === 'music' || e.kind === 'voice' || e.kind === 'sfx') kind = e.kind
    else {
      kind = preset ? (PRESET_KIND.get(preset) as AudioKind) : (hasScore || hasSong) && !src && !sound ? 'music' : 'sfx'
      if (e.kind !== undefined) problems.push(`${name} has the kind "${String(e.kind).slice(0, 20)}"; it must be music, voice or sfx, so it was treated as ${kind}.`)
    }

    // A composed score: checked strictly; a broken one never plays half-way (the preset plays).
    let score: MotionScore | undefined
    if (hasScore) {
      const fallback = preset ? ', so the picked style plays instead' : ', so it was left out'
      if (src || sound) problems.push(`${name}: a composed score only plays in place of a music preset, so it was ignored.`)
      else if (kind !== 'music') problems.push(`${name}: a composed score is music, but this sound is ${kind}${fallback}.`)
      else {
        const r = parseScore(e.score, { styles: MUSIC_NAMES })
        if (r.ok) score = r.score
        else problems.push(`${name}: the composed score can't be played${fallback}. ${r.problems.join(' ')}`)
      }
      if (!score && !src && !preset && !sound && !hasSong) return
    }

    // An Evani.motion Audio song: a module in the folder, or the song inline (checked strictly; a
    // broken one never plays half-way: the preset plays, or the clip is left out).
    let song: MotionSong | undefined
    let songSrc: string | undefined
    let take: SongTakeEvent[] | undefined
    if (hasSong) {
      const fallback = preset ? ', so the picked style plays instead' : ', so it was left out'
      if (src || sound) problems.push(`${name}: a song only plays in place of a music preset, so it was ignored.`)
      else if (score) problems.push(`${name} has both a composed score and a song; the score plays, so the song was ignored.`)
      else if (typeof e.song === 'string') {
        const p = cleanSrc(e.song)
        if (!p || !/\.m?js$/i.test(p)) problems.push(`${name}: the song "${String(e.song).slice(0, 80)}" must be a .js module inside the motion folder (like "song.js")${fallback}.`)
        else songSrc = p
      } else {
        const r = parseSong(e.song)
        if (r.ok) song = r.song
        else problems.push(`${name}: the song can't be played${fallback}. ${r.problems.join(' ')}`)
      }
      if (song || songSrc) take = parseTake(e.take, song ?? null, name, problems)
      if (!song && !songSrc && !src && !preset && !sound && !score) return
    }

    const num = (key: string, label: string, def: number, lo: number, hi: number): number => {
      const v = e[key]
      if (v === undefined || v === null) return def
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        problems.push(`${name}: ${label} must be a number, so ${def} was used.`)
        return def
      }
      if (v < lo || v > hi) {
        const c = clamp(v, lo, hi)
        problems.push(`${name}: ${label} ${v} is outside ${lo} to ${hi}, so ${c} was used.`)
        return c
      }
      return v
    }
    const at = num('at', 'the start time', 0, 0, 3600)
    const gain = num('gain', 'the volume (gain)', 1, 0, 4)
    const fadeIn = num('fadeIn', 'the fade-in', 0, 0, 600)
    const fadeOut = num('fadeOut', 'the fade-out', 0, 0, 600)
    const trimStart = num('trimStart', 'the trim start', 0, 0, 3600)
    let trimEnd: number | undefined = e.trimEnd === undefined || e.trimEnd === null ? undefined : num('trimEnd', 'the trim end', 0, 0, 3600)
    if (trimEnd !== undefined && trimEnd <= trimStart) {
      problems.push(`${name}: the trim end (${trimEnd}s) must come after the trim start (${trimStart}s), so the trim end was ignored.`)
      trimEnd = undefined
    }
    let loop = false
    if (e.loop !== undefined && e.loop !== null) {
      if (typeof e.loop === 'boolean') loop = e.loop
      else problems.push(`${name}: loop must be true or false, so it doesn't loop.`)
    }
    let until: number | undefined = e.until === undefined || e.until === null ? undefined : num('until', 'the "until" time', 0, 0, 3600)
    if (until !== undefined && until <= at) {
      problems.push(`${name}: "until" (${until}s) must come after its start (${at}s), so it was ignored.`)
      until = undefined
    }
    let duck = 1
    if (e.duck !== undefined && e.duck !== null) {
      if (kind !== 'music') problems.push(`${name}: only music can be lowered under a voice (duck), so its duck setting was ignored.`)
      else duck = num('duck', 'the duck level', 1, 0, 1)
    }
    const ducking = parseDucking(e.ducking, name, problems)
    let bpm: number | undefined
    if (e.bpm !== undefined && e.bpm !== null) {
      if (!isMusicPreset(preset)) problems.push(`${name}: a tempo (bpm) only works with a music preset, so it was ignored.`)
      else bpm = Math.round(num('bpm', 'the tempo (bpm)', DEFAULT_BPM[preset as string], MIN_BPM, MAX_BPM))
    }
    if (preset && isMusicPreset(preset) && bpm === undefined) bpm = DEFAULT_BPM[preset]
    let seed: number | undefined
    if (e.seed !== undefined && e.seed !== null) {
      if (!isMusicPreset(preset)) problems.push(`${name}: a variant (seed) only works with a music preset, so it was ignored.`)
      else if (typeof e.seed !== 'number' || !Number.isInteger(e.seed) || e.seed < 0 || e.seed > MAX_SEED) problems.push(`${name}: the variant (seed) must be a whole number from 0 to ${MAX_SEED}, so the style's original loop was used.`)
      else seed = e.seed
    }

    used.add(id)
    const clip: AudioClip = { id, kind, at, gain, fadeIn, fadeOut, trimStart, loop, duck }
    if (src) clip.src = src
    if (preset) clip.preset = preset
    if (sound) clip.sound = sound
    if (trimEnd !== undefined) clip.trimEnd = trimEnd
    if (until !== undefined) clip.until = until
    if (bpm !== undefined) clip.bpm = bpm
    if (seed !== undefined) clip.seed = seed
    if (score) clip.score = score
    if (song) clip.song = song
    if (songSrc) clip.songSrc = songSrc
    if (take && take.length) clip.take = take
    if (ducking) clip.ducking = ducking
    clips.push(clip)
  })
  // A ducking key naming a sound that isn't there is said once per clip (kinds always fit).
  const ids = new Set(clips.map((c) => c.id))
  for (const c of clips) {
    const missing = c.ducking?.key.filter((k) => k !== 'voice' && k !== 'music' && k !== 'sfx' && !ids.has(k)) ?? []
    if (missing.length) problems.push(`Sound "${c.id}" is lowered under ${missing.map((k) => `"${k}"`).join(', ')}, but there is no such sound, so that key does nothing.`)
  }
  return { clips, problems }
}

// A file path inside the motion folder: forward slashes, no drive, no leading slash, no "..".
function cleanSrc(s: string): string | null {
  let p = s.trim().replace(/\\/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  if (!p || p.length > 260) return null
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || /^[a-z][a-z0-9+.-]*:/i.test(p)) return null
  const parts = p.split('/')
  if (parts.some((x) => x === '..' || x === '' || x === '.')) return null
  if (/[\u0000-\u001f]/.test(p)) return null
  return p
}

// The cache key of a clip's source: clips sharing a key share one decoded or synthesised buffer.
export function sourceKey(c: AudioClip): string {
  if (c.src) return `src:${c.src}`
  if (c.score) return `score:${scoreKey(c.score)}`
  if (c.song) return `song:${songKey(c.song, c.take)}`
  if (c.songSrc) return `songsrc:${c.songSrc}`
  if (c.preset) return isMusicPreset(c.preset) ? `preset:${c.preset}@${presetBpm(c.preset, c.bpm)}${c.seed !== undefined ? `~${c.seed}` : ''}` : `preset:${c.preset}`
  return `sound:${c.sound ?? ''}`
}

// ---------- the mix plan ----------

export interface MixPlanItem {
  clip: AudioClip
  key: string
  startSample: number // first output sample (inclusive)
  endSample: number // last output sample (exclusive), never past the video end
  sourceStart: number // trim start, in source samples at the mix rate
  sourceEnd: number // trim end (exclusive)
  loop: boolean
  fadeInSamples: number
  fadeOutSamples: number
}

function planOne(clip: AudioClip, key: string, length: number, total: number, sr: number): MixPlanItem | string {
  const startSample = Math.max(0, Math.round(clip.at * sr))
  if (startSample >= total) return 'starts after the video ends, so it is silent'
  const sourceStart = Math.min(length, Math.max(0, Math.round(clip.trimStart * sr)))
  const sourceEnd = clip.trimEnd === undefined ? length : Math.min(length, Math.max(sourceStart, Math.round(clip.trimEnd * sr)))
  const seg = sourceEnd - sourceStart
  if (seg <= 0) return length <= 0 ? 'is empty, so it is silent' : 'is trimmed to nothing, so it is silent'
  let end: number
  if (clip.loop) end = clip.until === undefined ? total : Math.round(clip.until * sr)
  else {
    end = startSample + seg
    if (clip.until !== undefined) end = Math.min(end, Math.round(clip.until * sr))
  }
  const endSample = Math.min(total, end)
  if (endSample <= startSample) return 'ends before it starts, so it is silent'
  const len = endSample - startSample
  let fadeInSamples = Math.max(0, Math.round(clip.fadeIn * sr))
  let fadeOutSamples = Math.max(0, Math.round(clip.fadeOut * sr))
  if (fadeInSamples + fadeOutSamples > len) {
    const f = len / (fadeInSamples + fadeOutSamples)
    fadeInSamples = Math.floor(fadeInSamples * f)
    fadeOutSamples = Math.floor(fadeOutSamples * f)
  }
  return { clip, key, startSample, endSample, sourceStart, sourceEnd, loop: clip.loop, fadeInSamples, fadeOutSamples }
}

export function mixPlan(clips: AudioClip[], o: { duration: number; sampleRate: number; lengths: Map<string, number> }): MixPlanItem[] {
  const sr = o.sampleRate > 0 ? o.sampleRate : MOTION_SAMPLE_RATE
  const total = Math.max(0, Math.round((Number.isFinite(o.duration) ? o.duration : 0) * sr))
  const out: MixPlanItem[] = []
  for (const clip of clips) {
    const key = sourceKey(clip)
    const length = o.lengths.get(key)
    if (length === undefined) continue
    const item = planOne(clip, key, length, total, sr)
    if (typeof item !== 'string') out.push(item)
  }
  return out
}

// ---------- the mixer ----------

// One target's ducking, worked out once per distinct key and setting.
type Duck =
  | { kind: 'span'; env: Float32Array; depth: number; post: null | { mix: number; makeup: number } }
  | { kind: 'curve'; gain: Float32Array }

export interface DuckMeter {
  id: string // the target clip
  step: number // seconds per value
  reduction: Float32Array // the most it was lowered in each step, dB (>= 0), before makeup and mix
  depth: number // its max reduction, dB (<= 0)
}

const HALF_PI = Math.PI / 2
const METER_STEP = 0.02

// One clip into the stereo sum: gain, fades, then its ducking. The multiply order is the old one,
// so motions without ducking (and old "duck" levels) give the same samples as before.
function addItem(it: MixPlanItem, src: { l: Float32Array; r: Float32Array }, left: Float32Array, right: Float32Array, duck: Duck | null): void {
  const { l: sl, r: sr2 } = src
  const gain = it.clip.gain
  if (gain === 0) return
  const { startSample: a, endSample: b, sourceStart, sourceEnd, fadeInSamples: fi, fadeOutSamples: fo } = it
  const fadeOutFrom = b - fo
  let pos = sourceStart
  for (let s = a; s < b; s++) {
    if (pos >= sourceEnd) {
      if (!it.loop) break
      pos = sourceStart
    }
    let g = gain
    const k = s - a
    if (k < fi) g *= Math.sin(HALF_PI * (k / fi))
    if (s >= fadeOutFrom && fo > 0) g *= Math.sin(HALF_PI * ((b - 1 - s) / fo))
    if (duck) {
      if (duck.kind === 'span') {
        let f = 1 - duck.depth * duck.env[s]
        if (duck.post) f = 1 - duck.post.mix + duck.post.mix * f * duck.post.makeup
        g *= f
      } else g *= duck.gain[s]
    }
    left[s] += sl[pos] * g
    right[s] += sr2[pos] * g
    pos++
  }
}

// Each target's ducking: its settings (or an old music clip's "duck" level), its key clips (never
// itself), and the gain per sample. Targets with the same key and settings share one curve.
function planDucks(items: MixPlanItem[], ready: Map<string, { l: Float32Array; r: Float32Array }>, total: number, sr: number): { ducks: Map<MixPlanItem, Duck>; meters: DuckMeter[] } {
  const ducks = new Map<MixPlanItem, Duck>()
  const meters: DuckMeter[] = []
  const made = new Map<string, { duck: Duck; reduction: Float32Array }>()
  for (const it of items) {
    const legacy = !it.clip.ducking && it.clip.kind === 'music' && it.clip.duck < 1 ? legacyDuck(it.clip.duck) : null
    const settings = it.clip.ducking ?? legacy?.settings
    if (!settings || settings.depth >= 0 || settings.mix <= 0) continue
    const keys = items.filter((k) => k !== it && keyMatches(settings.key, k.clip, it.clip.id))
    if (!keys.length) continue
    const cacheKey = JSON.stringify([settings, legacy ? legacy.level : null, keys.map((k) => items.indexOf(k))])
    let m = made.get(cacheKey)
    if (!m) {
      const mixAmt = settings.mix
      const makeup = Math.pow(10, settings.makeup / 20)
      if (settings.detection === 'span') {
        const env = spanEnvelope(keys, total, settings, sr)
        const depth = 1 - (legacy ? legacy.level : Math.pow(10, settings.depth / 20))
        const duck: Duck = { kind: 'span', env, depth, post: mixAmt === 1 && settings.makeup === 0 ? null : { mix: mixAmt, makeup } }
        m = { duck, reduction: meterBuckets((i) => -20 * Math.log10(Math.max(1e-6, 1 - depth * env[i])), total, sr, METER_STEP) }
      } else {
        // The key's own mix (gain and fades, before any ducking), then the detector and the curve.
        const kl = new Float32Array(total)
        const kr = new Float32Array(total)
        for (const k of keys) addItem(k, ready.get(k.key)!, kl, kr, null)
        const red = reductionCurve(keyLevel(kl, kr, sr, settings.detection), settings, sr)
        const gain = new Float32Array(total)
        for (let i = 0; i < total; i++) gain[i] = 1 - mixAmt + mixAmt * Math.pow(10, -red[i] / 20) * makeup
        m = { duck: { kind: 'curve', gain }, reduction: meterBuckets((i) => red[i], total, sr, METER_STEP) }
      }
      made.set(cacheKey, m)
    }
    ducks.set(it, m.duck)
    meters.push({ id: it.clip.id, step: METER_STEP, reduction: m.reduction, depth: settings.depth })
  }
  return { ducks, meters }
}

export function mix(o: { clips: AudioClip[]; sources: Map<string, Pcm>; duration: number; sampleRate?: number; normalize?: boolean }): {
  left: Float32Array
  right: Float32Array
  lufs: number
  peakDb: number
  problems: string[]
  ducking: DuckMeter[]
  gain: number // the loudness gain applied (1 with normalize off)
} {
  const sr = o.sampleRate && o.sampleRate > 0 ? Math.round(o.sampleRate) : MOTION_SAMPLE_RATE
  const total = Math.max(0, Math.round((Number.isFinite(o.duration) ? Math.max(0, o.duration) : 0) * sr))
  const left = new Float32Array(total)
  const right = new Float32Array(total)
  const problems: string[] = []

  // Sources at the mix rate, prepared once per key.
  const ready = new Map<string, { l: Float32Array; r: Float32Array }>()
  const items: MixPlanItem[] = []
  for (const clip of o.clips) {
    const key = sourceKey(clip)
    let src = ready.get(key)
    if (!src) {
      // Presets the caller didn't supply are made here (music as long as the video).
      const pcm = o.sources.get(key) ?? synthClip(clip, sr, o.duration)
      const prepared = pcm ? prepareSource(pcm, sr) : null
      if (!prepared) {
        problems.push(`Sound "${clip.id}" could not be loaded, so it was left out.`)
        continue
      }
      src = prepared
      ready.set(key, src)
    }
    const item = planOne(clip, key, src.l.length, total, sr)
    if (typeof item === 'string') problems.push(`Sound "${clip.id}" ${item}.`)
    else items.push(item)
  }

  const { ducks, meters } = planDucks(items, ready, total, sr)
  for (const it of items) addItem(it, ready.get(it.key)!, left, right, ducks.get(it) ?? null)

  const gain = o.normalize !== false ? normalizeLoudness(left, right, sr) : 1
  return { left, right, lufs: measureLufs(left, right, sr), peakDb: peakDb(left, right), problems, ducking: meters, gain }
}

// Loudness to -14 LUFS, then the limiter; a few passes so limiting doesn't leave it quieter.
// Returns the gain it applied in all (before the limiter), which the live decks play their bed at.
function normalizeLoudness(left: Float32Array, right: Float32Array, sr: number): number {
  let budgetDb = MAX_NORMALIZE_GAIN_DB
  let applied = 1
  for (let pass = 0; pass < 4; pass++) {
    const lufs = measureLufs(left, right, sr)
    if (!Number.isFinite(lufs)) return applied
    let db = TARGET_LUFS - lufs
    if (pass > 0 && Math.abs(db) < 0.05) return applied
    if (db > budgetDb) db = budgetDb
    budgetDb -= Math.max(0, db)
    const g = Math.pow(10, db / 20)
    applied *= g
    for (let i = 0; i < left.length; i++) {
      left[i] *= g
      right[i] *= g
    }
    limit(left, right, sr)
    if (budgetDb <= 0.01 && db >= 0) return applied
  }
  return applied
}

// Look-ahead peak limiter, stereo-linked. The wanted gain per sample is min(1, ceiling / peak);
// a sliding minimum over +-h samples then a moving average over +-h gives a smooth gain that is
// never above the wanted gain (every averaged value comes from a window that contains the
// sample), and a one-pole release lets it recover gently. A last clamp guards float rounding.
function limit(left: Float32Array, right: Float32Array, sr: number): void {
  const n = left.length
  if (!n) return
  let over = false
  const want = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const p = Math.max(Math.abs(left[i]), Math.abs(right[i]))
    if (p > CEILING) {
      want[i] = CEILING / p
      over = true
    } else want[i] = 1
  }
  if (!over) return
  const h = Math.max(1, Math.round(0.0025 * sr))
  const m = slidingMin(want, h)
  const rel = 1 - Math.exp(-1 / (0.08 * sr))
  // moving average of m over [i-h, i+h] (clamped at the edges)
  let sum = 0
  let lo = 0, hi = -1
  let r = 1
  for (let i = 0; i < n; i++) {
    const wantHi = Math.min(n - 1, i + h)
    while (hi < wantHi) sum += m[++hi]
    const wantLo = Math.max(0, i - h)
    while (lo < wantLo) sum -= m[lo++]
    const avg = sum / (hi - lo + 1)
    r = Math.min(avg, r + (1 - r) * rel)
    if (r < 1) {
      left[i] *= r
      right[i] *= r
    }
    if (left[i] > CEILING) left[i] = CEILING
    else if (left[i] < -CEILING) left[i] = -CEILING
    if (right[i] > CEILING) right[i] = CEILING
    else if (right[i] < -CEILING) right[i] = -CEILING
  }
}

// Minimum of x over [i-h, i+h] for every i (monotonic deque, O(n)).
function slidingMin(x: Float32Array, h: number): Float32Array {
  const n = x.length
  const out = new Float32Array(n)
  const dq = new Int32Array(n)
  let head = 0, tail = 0
  let next = 0
  for (let i = 0; i < n; i++) {
    const hiIdx = Math.min(n - 1, i + h)
    while (next <= hiIdx) {
      while (tail > head && x[dq[tail - 1]] >= x[next]) tail--
      dq[tail++] = next++
    }
    while (dq[head] < i - h) head++
    out[i] = x[dq[head]]
  }
  return out
}

function peakDb(left: Float32Array, right: Float32Array): number {
  let p = 0
  for (let i = 0; i < left.length; i++) {
    const a = Math.abs(left[i]), b = Math.abs(right[i])
    if (a > p) p = a
    if (b > p) p = b
  }
  return p > 0 ? 20 * Math.log10(p) : -Infinity
}

// A source as two channels at the mix rate, NaN/Infinity replaced by silence. Mono shares one
// array for both sides. Null when it has no channels or no usable rate.
function prepareSource(pcm: Pcm, sr: number): { l: Float32Array; r: Float32Array } | null {
  if (!pcm || !Array.isArray(pcm.channels) || pcm.channels.length === 0) return null
  const rate = Math.round(pcm.sampleRate)
  if (!(rate >= 1000 && rate <= 768000)) return null
  const chs = pcm.channels.slice(0, 2).map((c) => {
    let x = c
    if (rate !== sr) x = resample(c, rate, sr)
    for (let i = 0; i < x.length; i++) {
      if (!Number.isFinite(x[i])) {
        if (x === c) x = Float32Array.from(c)
        x[i] = 0
      }
    }
    return x
  })
  const l = chs[0]
  const r = chs[1] && chs[1].length === l.length ? chs[1] : l
  return { l, r }
}

// ---------- resampling: Kaiser-windowed sinc, polyphase ----------

const RS_HALF = 16 // zero crossings each side
const RS_BETA = 8.6
const RS_RES = 512 // table points per zero crossing
let rsTable: Float64Array | null = null

function besselI0(x: number): number {
  let sum = 1, term = 1
  const q = (x * x) / 4
  for (let k = 1; k < 50; k++) {
    term *= q / (k * k)
    sum += term
    if (term < sum * 1e-17) break
  }
  return sum
}

function kernelTable(): Float64Array {
  if (rsTable) return rsTable
  const n = RS_HALF * RS_RES + 2
  const t = new Float64Array(n)
  const i0b = besselI0(RS_BETA)
  for (let i = 0; i < n; i++) {
    const x = i / RS_RES
    if (x >= RS_HALF) { t[i] = 0; continue }
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
    const r = x / RS_HALF
    t[i] = sinc * (besselI0(RS_BETA * Math.sqrt(1 - r * r)) / i0b)
  }
  rsTable = t
  return t
}

function kernelAt(t: Float64Array, d: number): number {
  const x = Math.abs(d) * RS_RES
  const i = Math.floor(x)
  if (i >= t.length - 1) return 0
  const f = x - i
  return t[i] + (t[i + 1] - t[i]) * f
}

const gcd = (a: number, b: number): number => {
  while (b) [a, b] = [b, a % b]
  return a
}

// Output sample j sits at input time j * inRate / outRate, so a moment keeps its place.
export function resample(x: Float32Array, inRate: number, outRate: number): Float32Array {
  const outLen = Math.round((x.length * outRate) / inRate)
  const out = new Float32Array(outLen)
  if (!x.length || !outLen) return out
  const table = kernelTable()
  const cutoff = Math.min(1, outRate / inRate) * 0.97 // of the input Nyquist
  const reach = Math.ceil(RS_HALF / cutoff) // input samples each side
  const g = gcd(inRate, outRate)
  const phases = outRate / g // distinct fractional positions
  const step = inRate / g // input advance per `phases` outputs, in units of 1/phases
  const taps = 2 * reach
  const n = x.length
  const tapsFor = (frac: number, into: Float64Array): void => {
    // taps for input k = base - reach + 1 + m, frac = position - base in [0, 1)
    let s = 0
    for (let m = 0; m < taps; m++) {
      const d = (frac - (m - reach + 1)) * cutoff
      const v = kernelAt(table, d)
      into[m] = v
      s += v
    }
    if (s !== 0) for (let m = 0; m < taps; m++) into[m] /= s
  }
  if (phases <= 4096) {
    const bank = new Float64Array(phases * taps)
    const tmp = new Float64Array(taps)
    for (let p = 0; p < phases; p++) {
      tapsFor(p / phases, tmp)
      bank.set(tmp, p * taps)
    }
    for (let j = 0; j < outLen; j++) {
      const num = j * step // position * phases
      const base = Math.floor(num / phases)
      const p = num - base * phases
      const off = p * taps
      const k0 = base - reach + 1
      let acc = 0
      if (k0 >= 0 && k0 + taps <= n) {
        for (let m = 0; m < taps; m++) acc += x[k0 + m] * bank[off + m]
      } else {
        for (let m = 0; m < taps; m++) {
          const k = k0 + m
          if (k >= 0 && k < n) acc += x[k] * bank[off + m]
        }
      }
      out[j] = acc
    }
  } else {
    const tmp = new Float64Array(taps)
    for (let j = 0; j < outLen; j++) {
      const pos = (j * inRate) / outRate
      const base = Math.floor(pos)
      tapsFor(pos - base, tmp)
      const k0 = base - reach + 1
      let acc = 0
      for (let m = 0; m < taps; m++) {
        const k = k0 + m
        if (k >= 0 && k < n) acc += x[k] * tmp[m]
      }
      out[j] = acc
    }
  }
  return out
}

// ---------- loudness: ITU-R BS.1770-4 ----------

interface Bq { b0: number; b1: number; b2: number; a1: number; a2: number }

// K-weighting for any sample rate, from the analogue prototypes (as libebur128 does): a high
// shelf (+4 dB around 1.7 kHz, the head) then a high-pass near 38 Hz (RLB).
function kWeighting(sr: number): [Bq, Bq] {
  let f0 = 1681.974450955533
  const G = 3.999843853973347
  let Q = 0.7071752369554196
  let K = Math.tan((Math.PI * f0) / sr)
  const Vh = Math.pow(10, G / 20)
  const Vb = Math.pow(Vh, 0.4996667741545416)
  let a0 = 1 + K / Q + K * K
  const shelf: Bq = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0
  }
  f0 = 38.13547087602444
  Q = 0.5003270373238773
  K = Math.tan((Math.PI * f0) / sr)
  a0 = 1 + K / Q + K * K
  const hp: Bq = { b0: 1, b1: -2, b2: 1, a1: (2 * (K * K - 1)) / a0, a2: (1 - K / Q + K * K) / a0 }
  return [shelf, hp]
}

// Integrated loudness in LUFS; -Infinity for silence (or audio quieter than the -70 LUFS gate).
export function measureLufs(left: Float32Array, right: Float32Array, sampleRate: number): number {
  const sr = sampleRate > 0 ? sampleRate : MOTION_SAMPLE_RATE
  const n = Math.min(left.length, right.length)
  if (!n) return -Infinity
  const step = Math.max(1, Math.round(sr * 0.1)) // 100 ms: blocks are 4 steps with 75% overlap
  const segs = Math.floor(n / step)
  const [s1, s2] = kWeighting(sr)
  const useWhole = segs < 4
  const segSum = new Float64Array(Math.max(1, segs))
  let wholeSum = 0
  for (const ch of [left, right]) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0 // shelf state
    let u1 = 0, u2 = 0, z1 = 0, z2 = 0 // high-pass state
    const limitN = useWhole ? n : segs * step
    let seg = 0, inSeg = 0, acc = 0
    for (let i = 0; i < limitN; i++) {
      const x = ch[i]
      const y = s1.b0 * x + s1.b1 * x1 + s1.b2 * x2 - s1.a1 * y1 - s1.a2 * y2
      x2 = x1; x1 = x; y2 = y1; y1 = y
      const z = s2.b0 * y + s2.b1 * u1 + s2.b2 * u2 - s2.a1 * z1 - s2.a2 * z2
      u2 = u1; u1 = y; z2 = z1; z1 = z
      acc += z * z
      if (!useWhole && ++inSeg === step) {
        segSum[seg++] += acc
        acc = 0
        inSeg = 0
      }
    }
    if (useWhole) wholeSum += acc
  }
  const lk = (ms: number): number => -0.691 + 10 * Math.log10(ms)
  if (useWhole) {
    const ms = wholeSum / n
    if (!(ms > 0)) return -Infinity
    const l = lk(ms)
    return l > -70 ? l : -Infinity
  }
  const blocks = segs - 3
  const z = new Float64Array(blocks)
  for (let j = 0; j < blocks; j++) z[j] = (segSum[j] + segSum[j + 1] + segSum[j + 2] + segSum[j + 3]) / (4 * step)
  const absGate = Math.pow(10, (-70 + 0.691) / 10)
  let sum = 0, cnt = 0
  for (let j = 0; j < blocks; j++) if (z[j] > absGate) { sum += z[j]; cnt++ }
  if (!cnt) return -Infinity
  const relGate = (sum / cnt) * 0.1 // -10 LU
  sum = 0
  cnt = 0
  for (let j = 0; j < blocks; j++) if (z[j] > absGate && z[j] > relGate) { sum += z[j]; cnt++ }
  if (!cnt) return -Infinity
  return lk(sum / cnt)
}

// Max |x| of both channels per bucket, for the waveform lane.
export function peaks(left: Float32Array, right: Float32Array, buckets: number): Float32Array {
  const nb = Math.max(0, Math.floor(buckets))
  const out = new Float32Array(nb)
  const n = Math.max(left.length, right.length)
  if (!nb || !n) return out
  for (let b = 0; b < nb; b++) {
    const a = Math.floor((b * n) / nb)
    const e = Math.max(a + 1, Math.floor(((b + 1) * n) / nb))
    let p = 0
    for (let i = a; i < e && i < n; i++) {
      const l = i < left.length ? Math.abs(left[i]) : 0
      const r = i < right.length ? Math.abs(right[i]) : 0
      if (l > p) p = l
      if (r > p) p = r
    }
    out[b] = Number.isFinite(p) ? p : 0
  }
  return out
}

// ---------- WAV ----------

// 16-bit PCM stereo, no dither (so the bytes are always the same).
export function encodeWav(left: Float32Array, right: Float32Array, sampleRate: number): Uint8Array {
  const n = Math.max(left.length, right.length)
  const sr = Math.round(sampleRate)
  const bytes = new Uint8Array(44 + n * 4)
  const v = new DataView(bytes.buffer)
  const tag = (o: number, s: string): void => { for (let i = 0; i < 4; i++) bytes[o + i] = s.charCodeAt(i) }
  tag(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); tag(8, 'WAVE')
  tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true)
  v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true)
  tag(36, 'data'); v.setUint32(40, n * 4, true)
  const q = (x: number): number => {
    if (!(x === x)) return 0
    const s = Math.round(x * 32767)
    return s > 32767 ? 32767 : s < -32768 ? -32768 : s
  }
  for (let i = 0, o = 44; i < n; i++, o += 4) {
    v.setInt16(o, q(i < left.length ? left[i] : 0), true)
    v.setInt16(o + 2, q(i < right.length ? right[i] : 0), true)
  }
  return bytes
}

// PCM 8/16/24/32-bit integer and 32/64-bit float, any channel count (the first two are kept).
export function decodeWav(bytes: Uint8Array): Pcm | null {
  if (!bytes || bytes.length < 12) return null
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const str = (o: number): string => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3])
  if (str(0) !== 'RIFF' || str(8) !== 'WAVE') return null
  let fmt: { tag: number; ch: number; sr: number; bits: number; align: number } | null = null
  let dataOff = -1, dataLen = 0
  let o = 12
  while (o + 8 <= bytes.length) {
    const id = str(o)
    let size = v.getUint32(o + 4, true)
    const body = o + 8
    if (id === 'fmt ' && size >= 16 && body + 16 <= bytes.length) {
      let tag = v.getUint16(body, true)
      if (tag === 0xfffe && size >= 26 && body + 26 <= bytes.length) tag = v.getUint16(body + 24, true)
      fmt = { tag, ch: v.getUint16(body + 2, true), sr: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true), align: v.getUint16(body + 12, true) }
    } else if (id === 'data') {
      dataOff = body
      dataLen = Math.min(size, bytes.length - body)
      if (fmt) break
    }
    if (size > bytes.length) size = bytes.length
    o = body + size + (size & 1)
  }
  if (!fmt || dataOff < 0 || fmt.ch < 1 || fmt.sr < 1) return null
  const { tag, ch, bits } = fmt
  const bps = bits / 8
  const isFloat = tag === 3
  if (!(tag === 1 || tag === 3)) return null
  if (isFloat ? !(bits === 32 || bits === 64) : !(bits === 8 || bits === 16 || bits === 24 || bits === 32)) return null
  const frame = Math.max(fmt.align, bps * ch)
  const frames = Math.floor(dataLen / frame)
  const keep = Math.min(2, ch)
  const channels: Float32Array[] = []
  for (let c = 0; c < keep; c++) channels.push(new Float32Array(frames))
  for (let f = 0; f < frames; f++) {
    const base = dataOff + f * frame
    for (let c = 0; c < keep; c++) {
      const p = base + c * bps
      let x: number
      if (isFloat) x = bits === 32 ? v.getFloat32(p, true) : v.getFloat64(p, true)
      else if (bits === 16) x = v.getInt16(p, true) / 32768
      else if (bits === 24) {
        let s = bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16)
        if (s & 0x800000) s -= 0x1000000
        x = s / 8388608
      } else if (bits === 32) x = v.getInt32(p, true) / 2147483648
      else x = (bytes[p] - 128) / 128
      channels[c][f] = Number.isFinite(x) ? x : 0
    }
  }
  return { sampleRate: fmt.sr, channels }
}

// ---------- the synth ----------

interface Bus { L: Float32Array; R: Float32Array }
interface Gen { sr: number; n: number; wrap: boolean; rnd: () => number }

function makeRnd(seed: number): () => number {
  let s = seed >>> 0
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1
}

function hashName(name: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193)
  return h >>> 0
}

const mtof = (m: number): number => 440 * Math.pow(2, (m - 69) / 12)

class Biquad {
  b0 = 1; b1 = 0; b2 = 0; a1 = 0; a2 = 0
  x1 = 0; x2 = 0; y1 = 0; y2 = 0
  sr: number
  constructor(sr: number, type: 'lp' | 'hp' | 'bp' = 'lp', f = 1000, q = 0.7) {
    this.sr = sr
    this.set(type, f, q)
  }
  set(type: 'lp' | 'hp' | 'bp', f: number, q: number): void {
    f = Math.max(20, Math.min(f, this.sr * 0.45))
    const w = (2 * Math.PI * f) / this.sr, c = Math.cos(w), a = Math.sin(w) / (2 * q)
    let b0: number, b1: number, b2: number
    if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2 }
    else if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2 }
    else { b0 = a; b1 = 0; b2 = -a }
    const a0 = 1 + a
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = (-2 * c) / a0; this.a2 = (1 - a) / a0
  }
  run(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y
    return y
  }
}

const makeBus = (n: number): Bus => ({ L: new Float32Array(n), R: new Float32Array(n) })

// Add one stereo sample. A looping groove wraps note tails round to the start, so the loop is seamless.
function put(g: Gen, bus: Bus, i: number, l: number, r: number): void {
  if (i >= g.n || i < 0) {
    if (!g.wrap) return
    i = ((i % g.n) + g.n) % g.n
  }
  bus.L[i] += l
  bus.R[i] += r
}

const blep = (t: number, dt: number): number => {
  if (t < dt) { t /= dt; return t + t - t * t - 1 }
  if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1 }
  return 0
}

function kick(g: Gen, bus: Bus, t0: number, gain = 1, low = 46): void {
  const s = Math.floor(t0 * g.sr), len = Math.floor(0.45 * g.sr)
  let ph = 0
  for (let i = 0; i < len; i++) {
    const t = i / g.sr
    ph += (low + 110 * Math.exp(-t * 28)) / g.sr
    const env = Math.exp(-t * 7.5) * (t < 0.002 ? t / 0.002 : 1)
    const click = Math.exp(-t * 300) * g.rnd() * 0.25
    const v = (Math.sin(2 * Math.PI * ph) * env + click) * gain
    put(g, bus, s + i, v, v)
  }
}

function clap(g: Gen, bus: Bus, t0: number, gain = 1): void {
  const s = Math.floor(t0 * g.sr), len = Math.floor(0.35 * g.sr)
  const bp = new Biquad(g.sr, 'bp', 1400, 1.2), bp2 = new Biquad(g.sr, 'bp', 1900, 1.0)
  for (let i = 0; i < len; i++) {
    const t = i / g.sr
    let env = Math.exp(-t * 16)
    if (t >= 0) env += Math.exp(-t * 120) * 0.9
    if (t >= 0.011) env += Math.exp(-(t - 0.011) * 120) * 0.9
    if (t >= 0.023) env += Math.exp(-(t - 0.023) * 120) * 0.9
    const n = g.rnd()
    put(g, bus, s + i, bp.run(n) * env * 0.9 * gain, bp2.run(n) * env * 0.9 * gain)
  }
}

function hat(g: Gen, bus: Bus, t0: number, open = false, gain = 1, pan = 0.15): void {
  const s = Math.floor(t0 * g.sr), dec = open ? 9 : 55, len = Math.floor((open ? 0.4 : 0.09) * g.sr)
  const hp = new Biquad(g.sr, 'hp', 7500, 0.8)
  for (let i = 0; i < len; i++) {
    const v = hp.run(g.rnd()) * Math.exp(-(i / g.sr) * dec) * 0.32 * gain
    put(g, bus, s + i, v * (1 - pan), v * (1 + pan))
  }
}

function shaker(g: Gen, bus: Bus, t0: number, gain = 1): void {
  const s = Math.floor(t0 * g.sr), len = Math.floor(0.12 * g.sr)
  const bp = new Biquad(g.sr, 'bp', 6000, 0.9)
  for (let i = 0; i < len; i++) {
    const t = i / g.sr
    const v = bp.run(g.rnd()) * Math.min(1, t / 0.02) * Math.exp(-t * 30) * 0.35 * gain
    put(g, bus, s + i, v * 0.7, v * 1.3)
  }
}

interface SynthOpts {
  cutoff?: number; cutoffEnd?: number; sweep?: number; q?: number; attack?: number; release?: number
  detune?: number; voices?: number; wave?: 'saw' | 'square' | 'sine' | 'tri'; pan?: number
  decay?: number; sustain?: number; fenv?: number; fdecay?: number
}

function synth(g: Gen, bus: Bus, t0: number, dur: number, midi: number, gain: number, o: SynthOpts = {}): void {
  const SR = g.sr
  const s = Math.floor(t0 * SR)
  const rel = o.release ?? 0.15, att = o.attack ?? 0.005
  const len = Math.floor((dur + rel) * SR)
  const voices = o.voices ?? 1, det = o.detune ?? 0.12
  const lf = new Biquad(SR), rf = new Biquad(SR)
  const phases = Array.from({ length: voices }, (_, v) => (v * 0.37) % 1)
  const f0 = mtof(midi)
  const c0 = o.cutoff ?? 2000, c1 = o.cutoffEnd ?? c0
  const norm = 1 / Math.sqrt(voices)
  const dts: number[] = [], pl: number[] = [], pr: number[] = []
  for (let v = 0; v < voices; v++) {
    const spread = voices === 1 ? 0 : (v / (voices - 1) - 0.5) * 2
    dts.push((f0 * Math.pow(2, (spread * det) / 12)) / SR)
    const pan = voices === 1 ? (o.pan ?? 0) : spread * 0.8
    pl.push((1 - pan) * 0.5)
    pr.push((1 + pan) * 0.5)
  }
  const wave = o.wave ?? 'saw'
  for (let i = 0; i < len; i++) {
    const t = i / SR
    if ((i & 31) === 0) {
      const k = Math.min(1, t / Math.max(0.001, o.sweep ?? dur))
      const fenv = o.fenv ? o.fenv * Math.exp(-t * (o.fdecay ?? 12)) : 0
      lf.set('lp', c0 + (c1 - c0) * k + fenv, o.q ?? 0.8)
      rf.set('lp', c0 + (c1 - c0) * k + fenv, o.q ?? 0.8)
    }
    let env = t < att ? t / att : 1
    if (o.decay) env *= Math.exp(-(t - att) * o.decay) * (1 - (o.sustain ?? 0)) + (o.sustain ?? 0)
    if (t > dur) env *= Math.max(0, 1 - (t - dur) / rel)
    let l = 0, r = 0
    for (let v = 0; v < voices; v++) {
      const dt = dts[v]
      let p = phases[v]
      let x: number
      if (wave === 'square') x = (p < 0.5 ? 1 : -1) + blep(p, dt) - blep((p + 0.5) % 1, dt)
      else if (wave === 'sine') x = Math.sin(2 * Math.PI * p)
      else if (wave === 'tri') x = 1 - 4 * Math.abs(p - 0.5)
      else x = 2 * p - 1 - blep(p, dt)
      p += dt
      if (p >= 1) p -= 1
      phases[v] = p
      l += x * pl[v]
      r += x * pr[v]
    }
    put(g, bus, s + i, lf.run(l * norm) * env * gain, rf.run(r * norm) * env * gain)
  }
}

// Mallet / bell: a few sine partials with fast decays. `parts` are [ratio, level, decay].
const MALLET: number[][] = [[1, 1, 3.2], [2.0, 0.35, 6], [3.01, 0.18, 9], [4.2, 0.08, 14]]
const BELL: number[][] = [[1, 1, 2.2], [2.76, 0.4, 4], [5.4, 0.2, 8], [8.93, 0.08, 12]]
function mallet(g: Gen, bus: Bus, t0: number, midi: number, gain: number, pan = 0, parts = MALLET, seconds = 1.2): void {
  const s = Math.floor(t0 * g.sr), len = Math.floor(seconds * g.sr), f = mtof(midi)
  // partials above 0.45 x the rate are dropped; each level decays by a fixed factor per sample
  const live = parts.filter(([m]) => f * m < g.sr * 0.45)
  // sines by rotation (cos/sin of the step once per partial), levels as amplitude x sin
  const np = live.length
  const cs = live.map(([m]) => Math.cos((2 * Math.PI * f * m) / g.sr))
  const sn = live.map(([m]) => Math.sin((2 * Math.PI * f * m) / g.sr))
  const re = live.map(([, a]) => a) // amplitude x cos(phase), phase 0
  const im = live.map(() => 0) // amplitude x sin(phase)
  const dec = live.map(([, , d]) => Math.exp(-d / g.sr))
  for (let i = 0; i < len; i++) {
    const t = i / g.sr
    let x = 0
    for (let p = 0; p < np; p++) {
      x += im[p]
      const k = dec[p]
      const r2 = (re[p] * cs[p] - im[p] * sn[p]) * k
      im[p] = (re[p] * sn[p] + im[p] * cs[p]) * k
      re[p] = r2
    }
    x *= Math.min(1, t / 0.002) * gain
    if (i > len - 256) x *= (len - i) / 256
    put(g, bus, s + i, x * (1 - pan), x * (1 + pan))
  }
}

function riser(g: Gen, bus: Bus, t0: number, t1: number, gain = 1, tone = 0): void {
  const s = Math.floor(t0 * g.sr), len = Math.floor((t1 - t0) * g.sr)
  const bl = new Biquad(g.sr), br = new Biquad(g.sr)
  let ph = 0
  for (let i = 0; i < len; i++) {
    const k = i / len
    if ((i & 31) === 0) { bl.set('bp', 300 + 7000 * k * k, 2.5); br.set('bp', 320 + 7400 * k * k, 2.5) }
    const env = k * k * 0.5 * gain
    ph += (200 + 1400 * k * k) / g.sr
    const sine = tone ? Math.sin(2 * Math.PI * ph) * tone * k * k * gain : 0
    put(g, bus, s + i, bl.run(g.rnd()) * env + sine, br.run(g.rnd()) * env + sine)
  }
}

function whoosh(g: Gen, bus: Bus, tc: number, gain = 1, pre = 0.35, post = 0.45, lo = 900, hi = 4900): void {
  const s = Math.floor((tc - pre) * g.sr), len = Math.floor((pre + post) * g.sr)
  const bl = new Biquad(g.sr), br = new Biquad(g.sr)
  for (let i = 0; i < len; i++) {
    const t = i / g.sr - pre
    const f = t < 0 ? lo + (hi - lo) * (1 + t / pre) : hi - (hi - lo) * 0.9 * Math.min(1, t / post)
    if ((i & 31) === 0) { bl.set('bp', f, 1.4); br.set('bp', f * 1.06, 1.4) }
    const env = t < 0 ? Math.pow(1 + t / pre, 2.5) : Math.exp(-t * 7)
    const pan = Math.sin(t * 6) * 0.5
    put(g, bus, s + i, bl.run(g.rnd()) * env * 0.22 * gain * (1 - pan), br.run(g.rnd()) * env * 0.22 * gain * (1 + pan))
  }
}

function impact(g: Gen, bus: Bus, t0: number, gain = 1): void {
  const s = Math.floor(t0 * g.sr), len = Math.floor(2.2 * g.sr)
  const hp = new Biquad(g.sr, 'hp', 3000, 0.7)
  let ph = 0
  for (let i = 0; i < len; i++) {
    const t = i / g.sr
    ph += (38 + 60 * Math.exp(-t * 10)) / g.sr
    const boom = Math.sin(2 * Math.PI * ph) * Math.exp(-t * 2.2) * 0.8 * Math.min(1, t / 0.002)
    const splash = hp.run(g.rnd()) * Math.exp(-t * 2.8) * 0.18
    put(g, bus, s + i, (boom + splash) * gain, (boom + splash * 0.9) * gain)
  }
}

// Comb + all-pass reverb (Freeverb-style). For a loop it runs two laps so the tail of the end
// flows into the start, and only the second lap is kept.
function reverb(g: Gen, bus: Bus, wet = 0.3, size = 0.84): Bus {
  const n = g.n
  const out = makeBus(n)
  const sc = g.sr / 44100
  const combs = [1557, 1617, 1491, 1422, 1277, 1356].map((x) => Math.floor(x * sc))
  const aps = [556, 441].map((x) => Math.floor(x * sc))
  const laps = g.wrap ? 2 : 1
  for (const [ci, off] of [[0, 0], [1, 23]]) {
    const inp = ci === 0 ? bus.L : bus.R, o = ci === 0 ? out.L : out.R
    // all comb lines in one buffer (offsets cb0), state in flat arrays: fast hot loop
    const nc = combs.length
    const cLen = Int32Array.from(combs, (len) => len + off)
    const cb0 = new Int32Array(nc)
    for (let c = 1; c < nc; c++) cb0[c] = cb0[c - 1] + cLen[c - 1]
    const cBuf = new Float32Array(cb0[nc - 1] + cLen[nc - 1])
    const cPos = new Int32Array(nc)
    const cS = new Float64Array(nc)
    const a0Buf = new Float32Array(aps[0] + off), a1Buf = new Float32Array(aps[1] + off)
    let a0 = 0, a1 = 0
    for (let lap = 0; lap < laps; lap++) {
      const keep = lap === laps - 1
      for (let i = 0; i < n; i++) {
        const x = inp[i] * 0.015
        let y = 0
        for (let c = 0; c < nc; c++) {
          const at = cb0[c] + cPos[c]
          const v = cBuf[at]
          const s = v * 0.8 + cS[c] * 0.2
          cS[c] = s
          cBuf[at] = x + s * size
          if (++cPos[c] === cLen[c]) cPos[c] = 0
          y += v
        }
        let v = a0Buf[a0]
        a0Buf[a0] = y + v * 0.5
        if (++a0 === a0Buf.length) a0 = 0
        y = v - y * 0.5
        v = a1Buf[a1]
        a1Buf[a1] = y + v * 0.5
        if (++a1 === a1Buf.length) a1 = 0
        y = v - y * 0.5
        if (keep) o[i] = y * wet * 8
      }
    }
  }
  return out
}

// Ping-pong echo, low-passed; circular like the reverb.
function echo(g: Gen, bus: Bus, time: number, fb = 0.38, wet = 0.35): Bus {
  const n = g.n
  const d = Math.max(1, Math.floor(time * g.sr))
  const out = makeBus(n)
  const lp = new Biquad(g.sr, 'lp', 3500, 0.7), lp2 = new Biquad(g.sr, 'lp', 3500, 0.7)
  const laps = g.wrap ? 2 : 1
  for (let lap = 0; lap < laps; lap++) {
    for (let i = 0; i < n; i++) {
      const back = i - d
      const ok = back >= 0 || g.wrap
      const j = back >= 0 ? back : back + n
      const dl = ok ? out.R[j] : 0
      const dr = ok ? out.L[j] : 0
      out.L[i] = lp.run((ok ? (bus.L[j] + bus.R[j]) * 0.5 : 0) + dl * fb)
      out.R[i] = lp2.run(dr * fb)
    }
  }
  const res = makeBus(n)
  for (let i = 0; i < n; i++) { res.L[i] = out.L[i] * wet; res.R[i] = out.R[i] * wet }
  return res
}

function peakNormalize(L: Float32Array, R: Float32Array, target: number): void {
  let p = 0
  for (let i = 0; i < L.length; i++) p = Math.max(p, Math.abs(L[i]), Math.abs(R[i]))
  if (!(p > 0) || !Number.isFinite(p)) return
  const k = target / p
  for (let i = 0; i < L.length; i++) { L[i] *= k; R[i] *= k }
}

// ---------- sfx presets (each has its own natural length) ----------

const SFX_PEAK = Math.pow(10, -3 / 20)

function sfxLength(name: string): number {
  switch (name) {
    case 'pop': return 0.16
    case 'click': return 0.05
    case 'tick': return 0.07
    case 'whoosh': return 0.85
    case 'swoosh': return 0.42
    case 'riser': return 2.0
    case 'impact': return 2.2
    case 'boom': return 2.8
    case 'ding': return 1.6
    case 'chime': return 2.4
    case 'bass-drop': return 1.8
    case 'shimmer': return 2.5
    default: return 0
  }
}

function makeSfx(name: string, g: Gen): Bus {
  const SR = g.sr, n = g.n
  const b = makeBus(n)
  const mono = (i: number, v: number): void => { b.L[i] += v; b.R[i] += v }
  switch (name) {
    case 'pop': {
      // a bubble: a quick upward pitch blip with a tiny click on top
      const hp = new Biquad(SR, 'hp', 4000, 0.7)
      let ph = 0
      for (let i = 0; i < n; i++) {
        const t = i / SR
        ph += (380 + 1300 * (1 - Math.exp(-t * 45))) / SR
        const env = Math.min(1, t / 0.001) * Math.exp(-t * 36)
        mono(i, Math.sin(2 * Math.PI * ph) * env + hp.run(g.rnd()) * Math.exp(-t * 900) * 0.35)
      }
      break
    }
    case 'click': {
      const bp = new Biquad(SR, 'bp', 3500, 1.5)
      for (let i = 0; i < n; i++) {
        const t = i / SR
        mono(i, bp.run(g.rnd()) * Math.exp(-t * 260) * 1.6 + Math.sin(2 * Math.PI * 1800 * t) * Math.exp(-t * 400) * 0.5)
      }
      break
    }
    case 'tick': {
      const hp = new Biquad(SR, 'hp', 6000, 0.7)
      for (let i = 0; i < n; i++) {
        const t = i / SR
        mono(i, Math.sin(2 * Math.PI * 4200 * t) * Math.exp(-t * 90) * 0.5 + Math.sin(2 * Math.PI * 6300 * t) * Math.exp(-t * 140) * 0.25 + hp.run(g.rnd()) * Math.exp(-t * 600) * 0.3)
      }
      break
    }
    case 'whoosh':
      whoosh(g, b, 0.38, 1, 0.38, 0.47)
      break
    case 'swoosh': {
      // fast and bright, sweeping left to right
      const bl = new Biquad(SR), br = new Biquad(SR)
      for (let i = 0; i < n; i++) {
        const t = i / SR, k = i / n
        if ((i & 31) === 0) { const f = 1500 + 8000 * Math.sin((Math.PI / 2) * Math.min(1, t / 0.18)); bl.set('bp', f, 1.2); br.set('bp', f * 1.05, 1.2) }
        const env = t < 0.12 ? Math.pow(t / 0.12, 2) : Math.exp(-(t - 0.12) * 12)
        const pan = -0.7 + 1.4 * k
        b.L[i] += bl.run(g.rnd()) * env * (1 - pan)
        b.R[i] += br.run(g.rnd()) * env * (1 + pan)
      }
      break
    }
    case 'riser':
      riser(g, b, 0, n / SR, 1, 0.12)
      break
    case 'impact':
      impact(g, b, 0, 1)
      break
    case 'boom': {
      const lp = new Biquad(SR, 'lp', 180, 0.7)
      let ph = 0
      for (let i = 0; i < n; i++) {
        const t = i / SR
        ph += (28 + 70 * Math.exp(-t * 6)) / SR
        const x = Math.sin(2 * Math.PI * ph) * Math.exp(-t * 1.6) * Math.min(1, t / 0.002) + lp.run(g.rnd()) * Math.exp(-t * 2) * 1.2
        mono(i, Math.tanh(x * 1.5) / 1.5)
      }
      break
    }
    case 'ding':
      mallet(g, b, 0, 88, 1, 0, BELL, n / SR)
      break
    case 'chime': {
      const notes = [84, 88, 91, 96], pans = [-0.4, -0.13, 0.13, 0.4]
      for (let k = 0; k < 4; k++) mallet(g, b, k * 0.08, notes[k], 0.6, pans[k], BELL, n / SR - k * 0.08)
      break
    }
    case 'bass-drop': {
      let ph = 0
      for (let i = 0; i < n; i++) {
        const t = i / SR
        ph += (35 + 85 * Math.exp(-t * 2.2)) / SR
        let env = Math.min(1, t / 0.005) * Math.exp(-t * 1.2)
        if (t > n / SR - 0.2) env *= (n / SR - t) / 0.2
        const x = Math.sin(2 * Math.PI * ph) + 0.3 * Math.sin(4 * Math.PI * ph)
        mono(i, (Math.tanh(x * 2) / 2) * env)
      }
      break
    }
    case 'shimmer': {
      // high sine partials from a pentatonic set, each swelling and trembling on its own
      const scale = [84, 86, 88, 91, 93, 96, 98, 100, 103, 105, 108]
      const total = n / SR
      const hp = new Biquad(SR, 'hp', 9000, 0.7)
      const parts = Array.from({ length: 12 }, () => ({
        f: mtof(scale[Math.floor(((g.rnd() + 1) / 2) * scale.length) % scale.length]) * (1 + g.rnd() * 0.003),
        trem: 5 + (g.rnd() + 1) * 2,
        ph: (g.rnd() + 1) * Math.PI,
        pan: g.rnd() * 0.8,
        a: 0.06 + (g.rnd() + 1) * 0.03
      }))
      for (let i = 0; i < n; i++) {
        const t = i / SR
        const swell = Math.sin((Math.PI * t) / total)
        let l = 0, r = 0
        for (const p of parts) {
          if (p.f >= SR * 0.45) continue
          const x = Math.sin(2 * Math.PI * p.f * t + p.ph) * p.a * (0.6 + 0.4 * Math.sin(2 * Math.PI * p.trem * t + p.ph))
          l += x * (1 - p.pan)
          r += x * (1 + p.pan)
        }
        const sp = hp.run(g.rnd()) * 0.05
        b.L[i] += (l + sp) * swell * swell
        b.R[i] += (r + sp) * swell * swell
      }
      break
    }
  }
  // no click at the very end
  const tail = Math.min(n, Math.round(0.005 * SR))
  for (let k = 0; k < tail; k++) {
    const i = n - 1 - k
    b.L[i] *= k / tail
    b.R[i] *= k / tail
  }
  return b
}

// ---------- music presets: an 8-bar loop, tiled to the length asked for ----------
//
// Every music style has two ways to sound:
//   - no seed: its original loop. The first four styles (grooveOf) are kept note for note, so a
//     motion saved before variants existed sounds exactly as it did.
//   - a seed (one per video, written into motion.json): a variant made in the order generative
//     music projects use (synaesthesia, LoFi Engine, Scribbletune: ideas only, no code copied; see
//     THIRD_PARTY_NOTICES.md): key, mode, a chord progression walked through a weighted "which
//     chord may follow" table, bass line, melody, drums, then the tempo and swing. Same style and
//     seed, same samples, so the preview and every export match.

type DrumKind = 'four' | 'chill' | 'half' | 'none' | 'lofi' | 'bounce' | 'hype'
type BassKind = 'offbeat' | 'rolling' | 'sixteenth' | 'long' | 'pulse8' | 'walk' | 'none'
type LeadKind = 'arp' | 'mallet' | 'stab' | 'tune' | 'bells' | 'pluck' | 'none'

interface Groove {
  bpm: number
  prog: number[][]
  roots: number[]
  drums: DrumKind
  kickLow: number
  clap: number
  hats: number
  ghost: number
  shaker: number
  fill: boolean
  bass: BassKind
  lead: LeadKind
  padGain: number
  padCut: number
  padAttack: number
  padLow: boolean
  verb: number
  echoWet: number
  pump: number
  cinematic: boolean
  swing: number // 0..1: off-beat eighths land up to a triplet late (0 = straight)
  arp: number[] // 16 chord-tone indexes per bar for the arp lead
  hook: [number, number][] // [beat, chord tone] for the mallet and bell leads
  tune: [number, number][] // [beat, chord tone] for the cinematic tune
  motif: number[] // 8 eighth-note steps per bar for the pluck lead: a chord tone, or -1 for a rest
}

const C_AM = [57, 60, 64, 67], C_F = [53, 57, 60, 64], C_C = [55, 60, 64, 67], C_G = [55, 59, 62, 67]
const D_D = [57, 62, 66, 69], D_A = [57, 61, 64, 69], D_BM = [59, 62, 66, 71], D_G = [55, 59, 62, 67]
const G_EM = [55, 59, 64, 67], G_C = [55, 60, 64, 67], G_G = [55, 59, 62, 67], G_D = [54, 57, 62, 66]
const P_DM = [57, 62, 65, 69], P_BB = [58, 62, 65, 70], P_F = [57, 60, 65, 69], P_C = [55, 60, 64, 67]

const ARPS: number[][] = [
  [0, 1, 2, 3, 2, 1, 0, 2, 3, 1, 2, 3, 0, 2, 1, 3], // the original
  [0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3],
  [0, 2, 1, 3, 0, 2, 1, 3, 2, 0, 3, 1, 2, 0, 3, 1],
  [3, 2, 1, 0, 3, 2, 1, 0, 3, 1, 2, 0, 3, 1, 2, 0],
  [0, 0, 2, 1, 0, 0, 3, 2, 0, 0, 2, 1, 3, 2, 1, 0]
]
const HOOKS: [number, number][][] = [
  [[0, 3], [0.75, 2], [1.5, 1], [2, 2], [2.5, 3], [3, 0], [3.5, 2], [3.75, 1]], // the original
  [[0, 2], [1, 1], [1.5, 3], [2.5, 2], [3, 0], [3.5, 1]],
  [[0, 3], [0.5, 2], [1, 1], [2, 3], [2.5, 2], [3.5, 1]],
  [[0, 0], [1, 2], [2, 3], [2.75, 2], [3.5, 1]]
]
const TUNES: [number, number][][] = [
  [[0, 3], [1, 2], [1.5, 3], [2.5, 1], [3, 2], [3.5, 0]], // the original
  [[0, 0], [1, 1], [2, 2], [3, 3]],
  [[0, 2], [1.5, 3], [2, 1], [3, 2]]
]

const LEGACY_MUSIC = new Set(['upbeat', 'chill', 'cinematic', 'pulse'])

function grooveOf(name: string, bpm: number): Groove | null {
  const base = { bpm, kickLow: 46, ghost: 0, shaker: 0, fill: false, padLow: false, echoWet: 0, cinematic: false, swing: 0, arp: ARPS[0], hook: HOOKS[0], tune: TUNES[0], motif: [] as number[] }
  switch (name) {
    case 'upbeat':
      return { ...base, prog: [C_AM, C_F, C_C, C_G], roots: [33, 29, 36, 31], drums: 'four', clap: 0.75, hats: 0.9, ghost: 0.35, fill: true, bass: 'offbeat', lead: 'arp', padGain: 0.05, padCut: 1800, padAttack: 0.05, verb: 0.22, echoWet: 0.25, pump: 0.55 }
    case 'chill':
      return { ...base, prog: [D_D, D_A, D_BM, D_G], roots: [38, 33, 35, 31], drums: 'chill', clap: 0.4, hats: 0.35, shaker: 0.4, bass: 'rolling', lead: 'mallet', padGain: 0.055, padCut: 1200, padAttack: 0.3, verb: 0.32, echoWet: 0.38, pump: 0.3 }
    case 'cinematic':
      return { ...base, prog: [G_EM, G_C, G_G, G_D], roots: [40, 36, 31, 38], drums: 'half', kickLow: 38, clap: 0, hats: 0.25, bass: 'long', lead: 'tune', padGain: 0.065, padCut: 1400, padAttack: 0.6, padLow: true, verb: 0.36, echoWet: 0.3, pump: 0.25, cinematic: true }
    case 'pulse':
      return { ...base, prog: [P_DM, P_BB, P_F, P_C], roots: [38, 34, 41, 36], drums: 'four', clap: 0.55, hats: 0.8, ghost: 0.25, bass: 'sixteenth', lead: 'stab', padGain: 0.035, padCut: 1500, padAttack: 0.1, verb: 0.18, echoWet: 0.2, pump: 0.6 }
    default:
      return null
  }
}

// ---- variants ----

const MODES = {
  ionian: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  aeolian: [0, 2, 3, 5, 7, 8, 10]
} as const
export type MusicMode = keyof typeof MODES
const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']
const DEGREE_NAMES = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII']

// Which chord may follow which (scale degrees 0..6; row = from, column = to; 0 = never). Our own
// weights from common functional harmony (the idea of a weighted table is LoFi Engine's): home
// goes anywhere, IV and ii lean to V, V leans home or to vi, vi to IV or ii. No chord repeats itself.
const NEXT: number[][] = [
  [0, 2, 1, 3, 3, 3, 1],
  [1, 0, 1, 1, 4, 1, 1],
  [1, 1, 0, 3, 1, 3, 0],
  [3, 2, 1, 0, 3, 1, 1],
  [4, 1, 1, 2, 0, 3, 0],
  [1, 3, 1, 3, 2, 0, 0],
  [4, 0, 2, 0, 1, 1, 0]
]

interface StyleSynth {
  base: Pick<Groove, 'kickLow' | 'clap' | 'hats' | 'ghost' | 'shaker' | 'fill' | 'padGain' | 'padCut' | 'padAttack' | 'padLow' | 'verb' | 'echoWet' | 'pump' | 'cinematic'>
  modes: MusicMode[]
  starts: number[] // degrees a progression may start on
  sevenths: boolean // jazzier four-note chords instead of a triad plus its octave
  drums: DrumKind[]
  bass: BassKind[]
  lead: LeadKind[]
  swing: [number, number]
}

const sb = (o: Partial<StyleSynth['base']>): StyleSynth['base'] => ({ kickLow: 46, clap: 0, hats: 0, ghost: 0, shaker: 0, fill: false, padGain: 0.05, padCut: 1500, padAttack: 0.1, padLow: false, verb: 0.25, echoWet: 0, pump: 0, cinematic: false, ...o })

const STYLE_SYNTH: Record<string, StyleSynth> = {
  upbeat: { base: sb({ clap: 0.75, hats: 0.9, ghost: 0.35, fill: true, padGain: 0.05, padCut: 1800, padAttack: 0.05, verb: 0.22, echoWet: 0.25, pump: 0.55 }), modes: ['aeolian', 'ionian', 'mixolydian'], starts: [0, 5], sevenths: false, drums: ['four', 'bounce'], bass: ['offbeat', 'pulse8'], lead: ['arp', 'pluck', 'stab'], swing: [0, 0] },
  chill: { base: sb({ clap: 0.4, hats: 0.35, shaker: 0.4, padGain: 0.055, padCut: 1200, padAttack: 0.3, verb: 0.32, echoWet: 0.38, pump: 0.3 }), modes: ['ionian', 'lydian', 'dorian'], starts: [0, 3], sevenths: true, drums: ['chill', 'lofi'], bass: ['rolling', 'long'], lead: ['mallet', 'bells', 'pluck'], swing: [0.05, 0.3] },
  cinematic: { base: sb({ kickLow: 38, hats: 0.25, padGain: 0.065, padCut: 1400, padAttack: 0.6, padLow: true, verb: 0.36, echoWet: 0.3, pump: 0.25, cinematic: true }), modes: ['aeolian', 'dorian', 'ionian'], starts: [0, 5], sevenths: false, drums: ['half', 'none'], bass: ['long'], lead: ['tune', 'bells'], swing: [0, 0] },
  pulse: { base: sb({ clap: 0.55, hats: 0.8, ghost: 0.25, padGain: 0.035, padCut: 1500, padAttack: 0.1, verb: 0.18, echoWet: 0.2, pump: 0.6 }), modes: ['aeolian', 'phrygian', 'dorian'], starts: [0], sevenths: false, drums: ['four', 'hype'], bass: ['sixteenth', 'pulse8'], lead: ['stab', 'arp'], swing: [0, 0] },
  lofi: { base: sb({ kickLow: 44, clap: 0.35, hats: 0.4, ghost: 0.15, padGain: 0.05, padCut: 900, padAttack: 0.08, verb: 0.3, echoWet: 0.3, pump: 0.2 }), modes: ['dorian', 'ionian', 'aeolian'], starts: [0, 1, 3], sevenths: true, drums: ['lofi'], bass: ['long', 'walk'], lead: ['mallet', 'pluck', 'bells'], swing: [0.3, 0.6] },
  ambient: { base: sb({ kickLow: 40, padGain: 0.07, padCut: 1100, padAttack: 1.2, padLow: true, verb: 0.45, echoWet: 0.4 }), modes: ['lydian', 'ionian', 'dorian'], starts: [0, 3], sevenths: true, drums: ['none'], bass: ['long', 'none'], lead: ['bells', 'mallet', 'none'], swing: [0, 0] },
  bright: { base: sb({ kickLow: 48, clap: 0.5, hats: 0.6, ghost: 0.2, shaker: 0.3, fill: true, padGain: 0.045, padCut: 2200, padAttack: 0.05, verb: 0.22, echoWet: 0.25, pump: 0.35 }), modes: ['ionian', 'lydian', 'mixolydian'], starts: [0, 3], sevenths: false, drums: ['four', 'bounce'], bass: ['pulse8', 'offbeat'], lead: ['mallet', 'pluck', 'arp'], swing: [0, 0.1] },
  tension: { base: sb({ kickLow: 36, hats: 0.25, padGain: 0.06, padCut: 800, padAttack: 0.8, padLow: true, verb: 0.4, echoWet: 0.3, pump: 0.2, cinematic: true }), modes: ['phrygian', 'aeolian'], starts: [0], sevenths: false, drums: ['half', 'none'], bass: ['long', 'pulse8'], lead: ['tune', 'bells', 'none'], swing: [0, 0] },
  playful: { base: sb({ kickLow: 50, clap: 0.55, hats: 0.6, ghost: 0.3, shaker: 0.35, fill: true, padGain: 0.035, padCut: 2000, padAttack: 0.03, verb: 0.18, echoWet: 0.2, pump: 0.3 }), modes: ['ionian', 'mixolydian', 'lydian'], starts: [0, 3, 4], sevenths: false, drums: ['bounce', 'chill'], bass: ['walk', 'rolling'], lead: ['pluck', 'mallet'], swing: [0.15, 0.4] },
  retro: { base: sb({ clap: 0.65, hats: 0.7, ghost: 0.2, fill: true, padGain: 0.06, padCut: 1600, padAttack: 0.15, padLow: true, verb: 0.32, echoWet: 0.35, pump: 0.5 }), modes: ['aeolian', 'dorian', 'lydian'], starts: [0, 5], sevenths: false, drums: ['four', 'half'], bass: ['pulse8', 'sixteenth'], lead: ['arp', 'stab'], swing: [0, 0] },
  hype: { base: sb({ kickLow: 48, clap: 0.8, hats: 1, ghost: 0.4, fill: true, padGain: 0.04, padCut: 2400, padAttack: 0.02, verb: 0.18, echoWet: 0.2, pump: 0.65 }), modes: ['aeolian', 'phrygian', 'mixolydian'], starts: [0, 5], sevenths: false, drums: ['hype', 'four'], bass: ['sixteenth', 'offbeat'], lead: ['stab', 'arp'], swing: [0, 0] },
  gentle: { base: sb({ kickLow: 44, clap: 0.25, hats: 0.2, shaker: 0.3, padGain: 0.06, padCut: 1300, padAttack: 0.4, verb: 0.38, echoWet: 0.35, pump: 0.1 }), modes: ['ionian', 'lydian', 'mixolydian'], starts: [0, 3, 5], sevenths: true, drums: ['none', 'chill'], bass: ['long', 'rolling'], lead: ['mallet', 'bells', 'pluck'], swing: [0, 0.2] }
}

// A well-mixed 32-bit hash (so seeds 1, 2, 3 give unrelated variants, not neighbours).
function mix32(x: number): number {
  x = (x ^ (x >>> 16)) >>> 0
  x = Math.imul(x, 0x7feb352d) >>> 0
  x = (x ^ (x >>> 15)) >>> 0
  x = Math.imul(x, 0x846ca68b) >>> 0
  return (x ^ (x >>> 16)) >>> 0
}

const mod12 = (x: number): number => ((x % 12) + 12) % 12

export interface MusicVariant {
  style: string
  key: string // "D dorian"
  tonic: number // pitch class 0..11
  mode: MusicMode
  progression: string // "I-VI-IV-V" (scale degrees)
  degrees: number[]
  drums: DrumKind
  bass: BassKind
  lead: LeadKind
  swing: number
  arp: number
  hook: number
  tune: number
  motif: number[]
}

// The musical choices for one style and seed, in the pipeline order: key, mode, progression,
// bass, melody, drums, swing. Pure: same style and seed, same answer. Null for an unknown style.
export function musicVariant(style: string, seed: number): MusicVariant | null {
  const s = STYLE_SYNTH[style]
  if (!s) return null
  const r = makeRnd(mix32((hashName(style) ^ mix32(((seed >>> 0) + 0x9e3779b9) >>> 0)) >>> 0))
  r()
  const u = (): number => (r() + 1) / 2
  const pick = <T>(xs: readonly T[]): T => xs[Math.min(xs.length - 1, Math.floor(u() * xs.length))]
  const tonic = Math.min(11, Math.floor(u() * 12))
  const mode = pick(s.modes)
  const scale = MODES[mode]
  const fifthOk = (d: number): boolean => scale[(d + 4) % 7] + (d + 4 >= 7 ? 12 : 0) - scale[d] === 7
  let degrees: number[] = [0, 3, 4, 0]
  for (let tries = 0; tries < 12; tries++) {
    const starts = s.starts.filter(fifthOk)
    const out = [pick(starts.length ? starts : [0])]
    while (out.length < 4) {
      const prev = out[out.length - 1]
      const w = NEXT[prev].map((x, d) => (d !== prev && fifthOk(d) ? x : 0))
      const total = w.reduce((a, b) => a + b, 0)
      if (total <= 0) {
        out.push(0)
        continue
      }
      let x = u() * total
      let d = 0
      while (d < 6 && x >= w[d]) x -= w[d++]
      out.push(d)
    }
    degrees = out
    if (new Set(out).size >= 3) break
  }
  const bass = pick(s.bass)
  const lead = pick(s.lead)
  const arp = Math.floor(u() * ARPS.length) % ARPS.length
  const hook = Math.floor(u() * HOOKS.length) % HOOKS.length
  const tune = Math.floor(u() * TUNES.length) % TUNES.length
  // A motif of chord tones that mostly moves by step, with a few rests (never on the downbeat).
  const motif: number[] = []
  let at = Math.min(3, Math.floor(u() * 4))
  for (let k = 0; k < 8; k++) {
    if (k > 0 && u() < 0.28) {
      motif.push(-1)
      continue
    }
    const step = u()
    at = Math.max(0, Math.min(3, at + (step < 0.35 ? -1 : step < 0.7 ? 1 : step < 0.85 ? 0 : 2 * (u() < 0.5 ? -1 : 1))))
    motif.push(at)
  }
  const drums = pick(s.drums)
  const swing = Math.round((s.swing[0] + u() * (s.swing[1] - s.swing[0])) * 100) / 100
  const name = (d: number): string => {
    const third = scale[(d + 2) % 7] + (d + 2 >= 7 ? 12 : 0) - scale[d]
    return third === 3 ? DEGREE_NAMES[d].toLowerCase() : DEGREE_NAMES[d]
  }
  return { style, key: `${NOTE_NAMES[tonic]} ${mode}`, tonic, mode, progression: degrees.map(name).join('-'), degrees, drums, bass, lead, swing, arp, hook, tune, motif }
}

function variantGroove(style: string, bpm: number, seed: number): Groove | null {
  const s = STYLE_SYNTH[style]
  const v = musicVariant(style, seed)
  if (!s || !v) return null
  const scale = MODES[v.mode]
  const semi = (k: number): number => v.tonic + scale[k % 7] + 12 * Math.floor(k / 7)
  const prog = v.degrees.map((d) => {
    const tones = [d, d + 2, d + 4, ...(s.sevenths ? [d + 6] : [])].map((k) => 55 + mod12(semi(k) - 55)).sort((a, b) => a - b)
    if (!s.sevenths) tones.push(tones[0] + 12)
    return tones
  })
  const roots = v.degrees.map((d) => 28 + mod12(semi(d) - 28))
  // A little colour per seed in the pad's brightness, so two variants of one style differ in tone too.
  const shade = 0.85 + 0.3 * (mix32(seed ^ 0x51ed27) / 4294967296)
  return {
    ...s.base,
    padCut: Math.round(s.base.padCut * shade),
    bpm,
    prog,
    roots,
    drums: v.drums,
    bass: v.bass,
    lead: v.lead,
    swing: v.swing,
    arp: ARPS[v.arp],
    hook: HOOKS[v.hook],
    tune: TUNES[v.tune],
    motif: v.motif
  }
}

function makeGroove(st: Groove, g: Gen): Bus {
  const n = g.n
  const BEAT = 60 / st.bpm, BAR = BEAT * 4
  const drums = makeBus(n), bass = makeBus(n), pad = makeBus(n), lead = makeBus(n), fx = makeBus(n)
  const kicks: [number, number][] = []
  const K = (t: number, gain: number): void => { kick(g, drums, t, gain, st.kickLow); kicks.push([t, gain]) }
  const { arp, hook, tune } = st
  // Swing: an off-beat eighth lands late by up to a triplet (0 when the groove is straight).
  const SW8 = (st.swing * BEAT) / 6
  for (let b = 0; b < 8; b++) {
    const t = b * BAR
    const ch = st.prog[b % 4], root = st.roots[b % 4]
    const second = b >= 4
    // pad
    const cut = st.padCut + (second ? 300 : 0)
    for (const m of ch) synth(g, pad, t, BAR, m, st.padGain, { voices: 3, detune: 0.14, attack: st.padAttack, release: 0.4, cutoff: cut, cutoffEnd: st.cinematic ? cut + 700 : cut, q: 0.7 })
    if (st.padLow) synth(g, pad, t, BAR, ch[0] - 12, 0.05, { voices: 2, detune: 0.08, attack: 0.4, release: 0.4, cutoff: 700, q: 0.7, wave: 'tri' })
    // drums
    if (st.drums === 'four') {
      for (let k = 0; k < 4; k++) {
        const bt = t + k * BEAT
        K(bt, 1)
        if ((k === 1 || k === 3) && st.clap) clap(g, drums, bt, st.clap)
        hat(g, drums, bt + BEAT / 2, b % 2 === 1 && k === 3, st.hats)
        if (st.ghost) { hat(g, drums, bt + BEAT / 4, false, st.ghost, -0.3); hat(g, drums, bt + (3 * BEAT) / 4, false, st.ghost, -0.3) }
      }
      if (st.fill && b % 4 === 3) for (let k = 0; k < 4; k++) clap(g, drums, t + 3 * BEAT + (k * BEAT) / 4, 0.25 + k * 0.08)
    } else if (st.drums === 'chill') {
      K(t, 0.75)
      K(t + 2.5 * BEAT, 0.55)
      clap(g, drums, t + BEAT, st.clap)
      clap(g, drums, t + 3 * BEAT, st.clap)
      for (let q = 0; q < 16; q++) shaker(g, drums, t + (q * BEAT) / 4, (q % 2 ? 0.5 : 0.25) * (st.shaker / 0.5))
      for (let k = 0; k < 4; k++) hat(g, drums, t + k * BEAT + BEAT / 2 + SW8, false, st.hats, 0.3)
    } else if (st.drums === 'half') {
      K(t, 0.95)
      K(t + 2 * BEAT, 0.7)
      if (second) for (let e = 0; e < 8; e++) hat(g, drums, t + (e * BEAT) / 2, false, e % 2 ? st.hats * 0.7 : st.hats, e % 2 ? 0.4 : -0.4)
    } else if (st.drums === 'lofi') {
      // a lazy boom-bap: kick on 1 and the "and" of 3, a soft snare on 2 and 4, swung hats
      K(t, 0.8)
      K(t + 2.5 * BEAT + SW8, 0.6)
      if (b % 2 === 1) K(t + 1.75 * BEAT, 0.35)
      clap(g, drums, t + BEAT, st.clap)
      clap(g, drums, t + 3 * BEAT, st.clap)
      for (let e = 0; e < 8; e++) hat(g, drums, t + (e * BEAT) / 2 + (e % 2 ? SW8 : 0), false, e % 2 ? st.hats * 0.6 : st.hats, e % 2 ? 0.3 : -0.2)
      if (st.ghost && b % 4 === 3) hat(g, drums, t + 3.5 * BEAT + SW8, true, st.ghost)
    } else if (st.drums === 'bounce') {
      K(t, 1)
      K(t + 1.5 * BEAT + SW8, 0.7)
      K(t + 2.5 * BEAT + SW8, 0.8)
      if (st.clap) {
        clap(g, drums, t + BEAT, st.clap)
        clap(g, drums, t + 3 * BEAT, st.clap)
      }
      for (let e = 0; e < 8; e++) hat(g, drums, t + (e * BEAT) / 2 + (e % 2 ? SW8 : 0), false, e % 2 ? st.hats : st.hats * 0.5, e % 2 ? 0.25 : -0.25)
      if (st.shaker) for (let q = 1; q < 16; q += 2) shaker(g, drums, t + (q * BEAT) / 4 + SW8 / 2, st.shaker * 0.6)
      if (st.fill && b % 4 === 3) for (let k = 0; k < 4; k++) clap(g, drums, t + 3 * BEAT + (k * BEAT) / 4, 0.2 + k * 0.07)
    } else if (st.drums === 'hype') {
      // four on the floor with sixteenth hats, open hats on the off-beats and a snare roll into bar 5
      for (let k = 0; k < 4; k++) {
        const bt = t + k * BEAT
        K(bt, 1)
        if (k % 2 === 1 && st.clap) clap(g, drums, bt, st.clap)
        hat(g, drums, bt + BEAT / 2, true, st.hats * 0.55, 0.2)
        for (const q of [0.25, 0.75]) hat(g, drums, bt + q * BEAT, false, st.ghost, q < 0.5 ? -0.35 : 0.35)
      }
      if (st.fill && b % 4 === 3) for (let k = 0; k < 8; k++) clap(g, drums, t + 3 * BEAT + (k * BEAT) / 8, 0.15 + k * 0.06)
    } else if (st.shaker) {
      // 'none': no kit, at most a soft shaker on the eighths
      for (let e = 0; e < 8; e++) shaker(g, drums, t + (e * BEAT) / 2 + (e % 2 ? SW8 : 0), (e % 2 ? 0.35 : 0.2) * st.shaker)
    }
    // bass
    for (let e = 0; e < (st.bass === 'sixteenth' ? 16 : 8); e++) {
      if (st.bass === 'offbeat') {
        const et = t + (e * BEAT) / 2
        if (e % 2 === 1) synth(g, bass, et, BEAT / 2 - 0.03, root + (e === 7 ? 12 : 0), 0.26, { wave: 'saw', cutoff: 380, fenv: 900, fdecay: 18, q: 1.1, release: 0.03 })
      } else if (st.bass === 'rolling') {
        const et = t + (e * BEAT) / 2
        synth(g, bass, et, BEAT / 2 - 0.05, root + (e % 4 === 2 ? 12 : 0), 0.22, { wave: 'tri', cutoff: 900, q: 0.7, release: 0.04 })
      } else if (st.bass === 'sixteenth') {
        const et = t + (e * BEAT) / 4
        synth(g, bass, et, BEAT / 4 - 0.02, root + (e % 4 === 2 ? 12 : 0), e % 4 === 0 ? 0.24 : 0.18, { wave: 'saw', cutoff: 420, fenv: 700, fdecay: 22, q: 1.0, release: 0.02 })
      } else if (st.bass === 'pulse8') {
        const et = t + (e * BEAT) / 2 + (e % 2 ? SW8 : 0)
        synth(g, bass, et, BEAT / 2 - 0.04, root, e % 2 ? 0.17 : 0.22, { wave: 'saw', cutoff: 520, fenv: 500, fdecay: 16, q: 0.9, release: 0.03 })
      } else if (st.bass === 'walk' && e % 2 === 0) {
        // root, fifth, octave, fifth on the beats
        synth(g, bass, t + (e * BEAT) / 2, BEAT * 0.45, root + [0, 7, 12, 7][e / 2], 0.22, { wave: 'tri', cutoff: 1000, q: 0.7, release: 0.05 })
      }
    }
    if (st.bass === 'long') synth(g, bass, t, BAR - 0.1, root, 0.2, { wave: 'saw', voices: 2, cutoff: 500, q: 0.8, release: 0.3 })
    // lead
    if (st.lead === 'arp') {
      for (let k = 0; k < 16; k++) {
        const m = ch[arp[k]] + 12 + (k >= 12 && b % 2 ? 12 : 0)
        synth(g, lead, t + (k * BEAT) / 4, BEAT / 4 - 0.02, m, 0.075, { wave: 'square', cutoff: 2400, fenv: 2200, fdecay: 24, q: 1.4, release: 0.05, pan: k % 2 ? 0.35 : -0.35 })
      }
    } else if (st.lead === 'mallet') {
      for (const [beat, idx] of hook) {
        if (!second && beat > 2) continue
        mallet(g, lead, t + beat * BEAT, ch[idx] + 12, 0.15, idx % 2 ? 0.3 : -0.3)
      }
    } else if (st.lead === 'stab') {
      for (let e = 0; e < 4; e++) for (const m of ch.slice(1, 3)) synth(g, lead, t + e * BEAT + BEAT / 2, BEAT * 0.2, m + 12, 0.035, { wave: 'saw', voices: 2, cutoff: second ? 3200 : 2400, release: 0.06 })
    } else if (st.lead === 'tune') {
      if (second) for (const [beat, idx] of tune) mallet(g, lead, t + beat * BEAT, ch[idx] + 12, 0.16, idx % 2 ? 0.3 : -0.3)
    } else if (st.lead === 'bells') {
      // sparse bells: the on-beat notes of the hook first, all of it in the second half
      for (const [beat, idx] of hook) {
        if (!second && beat % 1 !== 0) continue
        mallet(g, lead, t + beat * BEAT, ch[idx] + 12, 0.11, idx % 2 ? 0.4 : -0.4, BELL, 2.4)
      }
    } else if (st.lead === 'pluck') {
      // the motif on the eighths, its last two steps answered differently in the second half
      for (let k = 0; k < 8; k++) {
        const idx = st.motif[second && k >= 6 ? (k + 3) % 8 : k] ?? -1
        if (idx < 0) continue
        synth(g, lead, t + (k * BEAT) / 2 + (k % 2 ? SW8 : 0), BEAT * 0.35, ch[idx] + 12, 0.07, { wave: 'tri', cutoff: 2600, fenv: 1800, fdecay: 20, q: 1, decay: 6, sustain: 0.2, release: 0.08, pan: k % 2 ? 0.25 : -0.25 })
      }
    }
  }
  if (st.cinematic) {
    // a hit on the downbeat and a riser into it from the last bar (the loop wraps it round)
    impact(g, fx, 0, 0.55)
    impact(g, fx, 4 * BAR, 0.35)
    riser(g, fx, 7 * BAR, 8 * BAR, 0.45)
  } else if (st.fill) {
    riser(g, fx, 7 * BAR, 8 * BAR, 0.25)
  }

  // sidechain pump: pad, bass and lead dip under each kick
  if (st.pump > 0) {
    const duck = new Float32Array(n).fill(1)
    const reach = Math.floor(0.3 * g.sr)
    for (const [kt, gain] of kicks) {
      const s = Math.floor(kt * g.sr), depth = st.pump * Math.min(1, gain)
      for (let i = 0; i < reach; i++) {
        const j = (s + i) % n
        const v = 1 - depth * Math.exp(-(i / g.sr) * 11)
        if (v < duck[j]) duck[j] = v
      }
    }
    for (const bus of [pad, bass, lead]) for (let i = 0; i < n; i++) { bus.L[i] *= duck[i]; bus.R[i] *= duck[i] }
  }

  const ec = st.echoWet ? echo(g, lead, BEAT * 0.75, 0.4, st.echoWet) : makeBus(n)
  const verbIn = makeBus(n)
  for (let i = 0; i < n; i++) {
    verbIn.L[i] = pad.L[i] * 0.6 + lead.L[i] * 0.5 + drums.L[i] * 0.08 + fx.L[i] * 0.3
    verbIn.R[i] = pad.R[i] * 0.6 + lead.R[i] * 0.5 + drums.R[i] * 0.08 + fx.R[i] * 0.3
  }
  const verb = reverb(g, verbIn, st.verb)

  // master: a gentle high-pass and soft saturation, two laps for a seamless filter state
  const out = makeBus(n)
  const hpL = new Biquad(g.sr, 'hp', 28, 0.7), hpR = new Biquad(g.sr, 'hp', 28, 0.7)
  for (let lap = 0; lap < 2; lap++) {
    for (let i = 0; i < n; i++) {
      const l = hpL.run(drums.L[i] * 0.62 + (bass.L[i] + pad.L[i] + lead.L[i] + ec.L[i] + verb.L[i]) * 1.5 + fx.L[i])
      const r = hpR.run(drums.R[i] * 0.62 + (bass.R[i] + pad.R[i] + lead.R[i] + ec.R[i] + verb.R[i]) * 1.5 + fx.R[i])
      if (lap === 1) { out.L[i] = Math.tanh(l * 1.7) / 1.7; out.R[i] = Math.tanh(r * 1.7) / 1.7 }
    }
  }
  peakNormalize(out.L, out.R, Math.pow(10, -3 / 20))
  return out
}

// A built-in sound. Sound effects have their own natural length (`duration` is not used for
// them); music is a seamless 8-bar loop at `bpm`, tiled to `duration` seconds (one loop when
// duration is 0). For music, a seed picks the variant (key, mode, chords, patterns); no seed keeps
// the style's original loop. Same name and options, same samples. Null for an unknown name.
export function synthPreset(name: string, o: { sampleRate: number; duration: number; bpm?: number; seed?: number }): Pcm | null {
  const kind = PRESET_KIND.get(name)
  if (!kind) return null
  const sr = Math.round(o.sampleRate)
  if (!(sr >= 8000 && sr <= 192000)) return null
  const seed = (hashName(name) ^ ((Number.isFinite(o.seed) ? (o.seed as number) : 0) >>> 0)) >>> 0
  const rnd = makeRnd(seed)
  if (kind === 'sfx') {
    const n = Math.max(1, Math.round(sfxLength(name) * sr))
    const bus = makeSfx(name, { sr, n, wrap: false, rnd })
    peakNormalize(bus.L, bus.R, SFX_PEAK)
    return { sampleRate: sr, channels: [bus.L, bus.R] }
  }
  const bpm = presetBpm(name, o.bpm)
  const seeded = Number.isFinite(o.seed)
  const st = !seeded && LEGACY_MUSIC.has(name) ? grooveOf(name, bpm) : variantGroove(name, bpm, seeded ? (o.seed as number) >>> 0 : 0)
  if (!st) return null
  const cycle = Math.max(1, Math.round(((8 * 4 * 60) / bpm) * sr))
  const loop = makeGroove(st, { sr, n: cycle, wrap: true, rnd })
  const want = Number.isFinite(o.duration) && o.duration > 0 ? Math.round(Math.min(o.duration, 3600) * sr) : cycle
  if (want === cycle) return { sampleRate: sr, channels: [loop.L, loop.R] }
  const L = new Float32Array(want), R = new Float32Array(want)
  for (let off = 0; off < want; off += cycle) {
    const len = Math.min(cycle, want - off)
    L.set(len === cycle ? loop.L : loop.L.subarray(0, len), off)
    R.set(len === cycle ? loop.R : loop.R.subarray(0, len), off)
  }
  return { sampleRate: sr, channels: [L, R] }
}

// A clip's own sound when it is made here: a composed score, or a built-in preset. Null otherwise.
// A score is rendered once per score, rate and length: the AI saves its scenes many times while the
// music stays the same, and every new version is mixed again. The mixer only reads its sources.
export function synthClip(clip: AudioClip, sampleRate: number, duration: number): Pcm | null {
  if (!clip.score && clip.song) return songClipPcm(clip, clip.song, sampleRate, duration)
  if (!clip.score && clip.songSrc) return null
  if (clip.score) {
    const key = `${scoreKey(clip.score)}|${Math.round(sampleRate)}|${duration}`
    const hit = scoreCache.get(key)
    if (hit) return hit
    const pcm = renderScore(clip.score, { sampleRate, duration })
    if (pcm) {
      scoreCache.set(key, pcm)
      while (scoreCache.size > SCORE_CACHE) scoreCache.delete(scoreCache.keys().next().value as string)
    }
    return pcm
  }
  return clip.preset ? synthPreset(clip.preset, { sampleRate, duration, bpm: clip.bpm, seed: clip.seed }) : null
}
const SCORE_CACHE = 2
const scoreCache = new Map<string, Pcm>()

// ---------- Evani.motion Audio songs ----------
//
// A song clip renders as long as it plays in the video (from its start, plus its trim, to the end;
// a song that doesn't loop stops after its last bar and a short tail), once per song, take, rate and
// length (the AI saves scenes often while the music stays). Its recordings (the sample pack, the
// motion's own .wav files) are handed in first with provideSongSamples, at any rate: they are made
// mono and resampled to the mix rate here, with the same resampler as every other sound.

const SONG_CACHE = 2
const songCache = new Map<string, Pcm>()
const songSampleStore = new Map<string, Float32Array>() // "<key>@<rate>"

export function provideSongSamples(samples: Map<string, Pcm>, sampleRate: number): void {
  const sr = Math.round(sampleRate)
  for (const [key, pcm] of samples) {
    const k = `${key}@${sr}`
    if (songSampleStore.has(k) || !pcm?.channels?.length) continue
    const n = pcm.channels[0].length
    let mono = pcm.channels[0]
    if (pcm.channels.length > 1) {
      mono = new Float32Array(n)
      const b = pcm.channels[1]
      for (let i = 0; i < n; i++) mono[i] = (pcm.channels[0][i] + (b[i] ?? 0)) * 0.5
    }
    const rate = Math.round(pcm.sampleRate)
    const at = rate === sr ? Float32Array.from(mono) : resample(mono, rate, sr)
    for (let i = 0; i < at.length; i++) if (!Number.isFinite(at[i])) at[i] = 0
    songSampleStore.set(k, at)
  }
}

// The recordings a song needs that haven't been handed in yet (load keys).
export function missingSongSamples(song: MotionSong, sampleRate: number): string[] {
  const sr = Math.round(sampleRate)
  return songSampleKeys(song).filter((k) => !songSampleStore.has(`${k}@${sr}`))
}

// The recordings handed in for a song, at the mix rate (for the live decks' engine).
export function songSamplesAt(song: MotionSong, sampleRate: number): Map<string, Float32Array> {
  const sr = Math.round(sampleRate)
  const out = new Map<string, Float32Array>()
  for (const k of songSampleKeys(song)) {
    const s = songSampleStore.get(`${k}@${sr}`)
    if (s) out.set(k, s)
  }
  return out
}

function songClipPcm(clip: AudioClip, song: MotionSong, sampleRate: number, duration: number): Pcm | null {
  const sr = Math.round(sampleRate)
  if (!(sr >= 8000 && sr <= 192000)) return null
  const seconds = songClipSeconds(clip, song, duration)
  const key = `${songKey(song, clip.take)}|${sr}|${seconds}`
  const hit = songCache.get(key)
  if (hit) return hit
  const out = renderSong(song, { sampleRate: sr, seconds, samples: songSamplesAt(song, sr), take: clip.take })
  const pcm: Pcm = { sampleRate: sr, channels: [out.left, out.right] }
  songCache.set(key, pcm)
  while (songCache.size > SONG_CACHE) songCache.delete(songCache.keys().next().value as string)
  return pcm
}

// How long a song clip renders in a video "duration" seconds long (the live decks use the same).
export function songClipSeconds(clip: Pick<AudioClip, 'at' | 'trimStart'>, song: MotionSong, duration: number): number {
  const room = Number.isFinite(duration) && duration > 0 ? Math.max(0.01, duration - Math.max(0, clip.at) + Math.max(0, clip.trimStart)) : 0
  return songRenderSeconds(song, room)
}

// ---------- composed scores ----------
//
// A score (shared/motionScore.ts, already checked) played through the same voices as the presets:
// its sections laid out to the video's length (scoreArrangement), every note, chord and drum hit
// turned into one event, then rendered block by block into a small ring buffer (a few seconds
// plus the longest note's tail), so a five-minute score never holds more than a few ring buffers
// and the finished track. Sidechain pump, ping-pong echo, reverb and the master filter run as
// streams over the blocks. Same score and length, same samples (a fixed event order, seeded noise).

const SCORE_BLOCK = 2 // seconds per block
const SCORE_LONGEST = 16 // seconds: no event lasts longer (with its release)
const SCORE_TAIL = SCORE_LONGEST + 1

interface ScoreEvent {
  at: number // first sample
  t: number // seconds
  play: (g: Gen, b: ScoreBuses) => void
}
interface ScoreBuses { drums: Bus; bass: Bus; pad: Bus; lead: Bus; fx: Bus }

const KITS: Record<string, { low: number; kick: number; snare: number; hat: number }> = {
  punchy: { low: 46, kick: 1, snare: 0.75, hat: 0.85 },
  soft: { low: 44, kick: 0.7, snare: 0.4, hat: 0.45 },
  deep: { low: 36, kick: 1, snare: 0.55, hat: 0.5 },
  tight: { low: 52, kick: 0.9, snare: 0.65, hat: 0.95 }
}

class StreamEcho {
  private bufIn: Float32Array
  private bufL: Float32Array
  private bufR: Float32Array
  private pos = 0
  private lp: Biquad
  private lp2: Biquad
  private d: number
  private fb: number
  private wet: number
  constructor(sr: number, d: number, fb: number, wet: number) {
    this.d = d
    this.fb = fb
    this.wet = wet
    this.bufIn = new Float32Array(d)
    this.bufL = new Float32Array(d)
    this.bufR = new Float32Array(d)
    this.lp = new Biquad(sr, 'lp', 3500, 0.7)
    this.lp2 = new Biquad(sr, 'lp', 3500, 0.7)
  }
  // One stereo sample in; the echo out goes to `o` ([l, r]).
  run(l: number, r: number, o: number[]): void {
    const p = this.pos
    const x = this.bufIn[p], dl = this.bufR[p], dr = this.bufL[p]
    const L = this.lp.run(x + dl * this.fb)
    const R = this.lp2.run(dr * this.fb)
    this.bufIn[p] = (l + r) * 0.5
    this.bufL[p] = L
    this.bufR[p] = R
    if (++this.pos === this.d) this.pos = 0
    o[0] = L * this.wet
    o[1] = R * this.wet
  }
}

class StreamVerb {
  private cBuf: Float32Array
  private cb0: Int32Array
  private cLen: Int32Array
  private cPos: Int32Array
  private cS: Float64Array
  private a0Buf: Float32Array
  private a1Buf: Float32Array
  private a0 = 0
  private a1 = 0
  private wet: number
  private size: number
  constructor(sr: number, off: number, wet: number, size: number) {
    this.wet = wet
    this.size = size
    const sc = sr / 44100
    const combs = [1557, 1617, 1491, 1422, 1277, 1356].map((x) => Math.floor(x * sc))
    const aps = [556, 441].map((x) => Math.floor(x * sc))
    const nc = combs.length
    this.cLen = Int32Array.from(combs, (len) => len + off)
    this.cb0 = new Int32Array(nc)
    for (let c = 1; c < nc; c++) this.cb0[c] = this.cb0[c - 1] + this.cLen[c - 1]
    this.cBuf = new Float32Array(this.cb0[nc - 1] + this.cLen[nc - 1])
    this.cPos = new Int32Array(nc)
    this.cS = new Float64Array(nc)
    this.a0Buf = new Float32Array(aps[0] + off)
    this.a1Buf = new Float32Array(aps[1] + off)
  }
  run(input: number): number {
    const x = input * 0.015
    let y = 0
    for (let c = 0; c < 6; c++) {
      const at = this.cb0[c] + this.cPos[c]
      const v = this.cBuf[at]
      const s = v * 0.8 + this.cS[c] * 0.2
      this.cS[c] = s
      this.cBuf[at] = x + s * this.size
      if (++this.cPos[c] === this.cLen[c]) this.cPos[c] = 0
      y += v
    }
    let v = this.a0Buf[this.a0]
    this.a0Buf[this.a0] = y + v * 0.5
    if (++this.a0 === this.a0Buf.length) this.a0 = 0
    y = v - y * 0.5
    v = this.a1Buf[this.a1]
    this.a1Buf[this.a1] = y + v * 0.5
    if (++this.a1 === this.a1Buf.length) this.a1 = 0
    y = v - y * 0.5
    return y * this.wet * 8
  }
}

// The events of a score over `seconds` (sorted by start, ties in the order they were written).
function scoreEvents(sc: MotionScore, seconds: number, sr: number): { events: ScoreEvent[]; kicks: [number, number][] } {
  const bar = scoreBarSeconds(sc)
  const step = 15 / sc.bpm
  const beat = step * 4
  const spb = sc.stepsPerBar
  const scale = MODES[sc.mode]
  const semi = (k: number): number => sc.tonic + scale[((k % 7) + 7) % 7] + 12 * Math.floor(k / 7)
  const kit = KITS[sc.instruments.drums] ?? KITS.punchy
  const ins = sc.instruments
  const swing = (s: number): number => (s % 4 === 2 ? (sc.mix.swing * beat) / 6 : 0)
  const home = 60 + sc.tonic // the melody's 0
  const events: ScoreEvent[] = []
  const kicks: [number, number][] = []
  const add = (t: number, play: ScoreEvent['play']): void => {
    if (t < 0 || t >= seconds) return
    events.push({ at: Math.floor(t * sr), t, play })
  }
  const dur = (x: number): number => Math.max(0.02, Math.min(SCORE_LONGEST - 1, x))
  let start = 0
  for (const sec of scoreArrangement(sc, seconds)) {
    if (start >= seconds) break
    const e = sec.energy
    const end = start + sec.bars * bar
    const chordAt = (barPos: number) => sec.chords[Math.floor(barPos / sec.chordBars + 1e-9) % sec.chords.length]
    // pad: one chord per chordBars
    if (ins.pad !== 'none') {
      for (let k = 0; k * sec.chordBars < sec.bars; k++) {
        const t = start + k * sec.chordBars * bar
        const len = dur(Math.min(sec.chordBars, sec.bars - k * sec.chordBars) * bar)
        const ch = sec.chords[k % sec.chords.length]
        const tones = [ch.d, ch.d + 2, ch.d + 4, ...(ch.seventh ? [ch.d + 6] : [])].map((x) => 55 + mod12(semi(x) - 55)).sort((a, b) => a - b)
        if (!ch.seventh) tones.push(tones[0] + 12)
        const cut = 900 + 1500 * e
        add(t, (g, b) => {
          for (const m of tones) {
            if (ins.pad === 'warm') synth(g, b.pad, t, len, m, 0.05, { voices: 3, detune: 0.14, attack: 0.3, release: 0.5, cutoff: cut, q: 0.7 })
            else if (ins.pad === 'glass') synth(g, b.pad, t, len, m + 12, 0.03, { voices: 2, detune: 0.08, attack: 0.06, release: 0.7, cutoff: cut + 1600, q: 0.8, wave: 'square' })
            else if (ins.pad === 'dark') synth(g, b.pad, t, len, m - 12, 0.055, { voices: 3, detune: 0.12, attack: 0.7, release: 0.6, cutoff: 500 + 500 * e, q: 0.9 })
            else synth(g, b.pad, t, len, m, 0.04, { voices: 4, detune: 0.2, attack: 0.6, release: 0.8, cutoff: cut + 600, cutoffEnd: cut + 1100, q: 0.7 })
          }
          if (ins.pad === 'dark' || ins.pad === 'warm') synth(g, b.pad, t, len, tones[0] - 12, 0.04, { voices: 2, detune: 0.08, attack: 0.4, release: 0.4, cutoff: 700, q: 0.7, wave: 'tri' })
        })
      }
    }
    // patterns, tiled over the section
    const place = (name: string | null, fn: (t: number, barPos: number, s: number, p: ScorePattern) => void): void => {
      const p = name ? sc.patterns[name] : undefined
      if (!p) return
      for (let b0 = 0; b0 < sec.bars; b0 += p.bars) {
        const steps = Math.min(p.bars, sec.bars - b0) * spb
        const at = start + b0 * bar
        if (p.type === 'drums') {
          for (const lane of Object.keys(p.lanes) as (keyof ScorePattern['lanes'])[]) for (const h of p.lanes[lane] ?? []) if (h.s < steps) fn(at + h.s * step + swing(h.s), b0 + h.s / spb, h.s, { ...p, notes: [], lanes: { [lane]: [h] } })
        } else for (const n of p.notes) if (n.s < steps) fn(at + n.s * step + swing(n.s), b0 + n.s / spb, n.s, { ...p, notes: [n] })
      }
    }
    const dg = 0.55 + 0.45 * e
    place(sec.drums, (t, _bp, _s, p) => {
      const lane = Object.keys(p.lanes)[0]
      const v = (p.lanes as Record<string, ScoreHit[]>)[lane][0].v / 0.8
      if (lane === 'kick') {
        kicks.push([t, Math.min(1, kit.kick * v)])
        add(t, (g, b) => kick(g, b.drums, t, kit.kick * v * dg, kit.low))
      } else if (lane === 'snare') add(t, (g, b) => clap(g, b.drums, t, kit.snare * v * dg))
      else if (lane === 'hat') add(t, (g, b) => hat(g, b.drums, t, false, kit.hat * v * dg, 0.2))
      else if (lane === 'open') add(t, (g, b) => hat(g, b.drums, t, true, kit.hat * 0.6 * v * dg, -0.2))
      else add(t, (g, b) => shaker(g, b.drums, t, 0.8 * v * dg))
    })
    if (ins.bass !== 'none')
      place(sec.bass, (t, bp, _s, p) => {
        const n = p.notes[0]
        const ch = chordAt(bp)
        const root = 28 + mod12(semi(ch.d) - 28)
        const m = root + semi(ch.d + n.n) - semi(ch.d)
        const len = dur(n.l * step - 0.02)
        const gain = (n.v / 0.8) * (0.85 + 0.15 * e)
        add(t, (g, b) => {
          if (ins.bass === 'synth') synth(g, b.bass, t, len, m, 0.25 * gain, { wave: 'saw', cutoff: 380, fenv: 900, fdecay: 18, q: 1.1, release: 0.03 })
          else if (ins.bass === 'round') synth(g, b.bass, t, len, m, 0.24 * gain, { wave: 'tri', cutoff: 900, q: 0.7, release: 0.05 })
          else if (ins.bass === 'sub') synth(g, b.bass, t, len, m, 0.3 * gain, { wave: 'sine', cutoff: 500, q: 0.7, release: 0.08 })
          else synth(g, b.bass, t, len, m, 0.26 * gain, { wave: 'saw', cutoff: 500, fenv: 1400, fdecay: 25, q: 1, decay: 8, sustain: 0.15, release: 0.05 })
        })
      })
    if (ins.lead !== 'none') {
      let k = 0
      place(sec.melody, (t, _bp, _s, p) => {
        const n = p.notes[0]
        const m = home + semi(n.n) - sc.tonic
        const len = dur(n.l * step - 0.02)
        const gain = (n.v / 0.8) * (0.7 + 0.3 * e)
        const pan = k++ % 2 ? 0.25 : -0.25
        add(t, (g, b) => {
          if (ins.lead === 'pluck') synth(g, b.lead, t, len, m, 0.075 * gain, { wave: 'tri', cutoff: 2600, fenv: 1800, fdecay: 20, q: 1, decay: 6, sustain: 0.2, release: 0.08, pan })
          else if (ins.lead === 'mallet') mallet(g, b.lead, t, m, 0.15 * gain, pan)
          else if (ins.lead === 'bell') mallet(g, b.lead, t, m, 0.11 * gain, pan * 1.4, BELL, 2.4)
          else if (ins.lead === 'square') synth(g, b.lead, t, len, m, 0.07 * gain, { wave: 'square', cutoff: 2400, fenv: 2200, fdecay: 24, q: 1.4, release: 0.05, pan })
          else if (ins.lead === 'saw') synth(g, b.lead, t, len, m, 0.06 * gain, { wave: 'saw', voices: 2, detune: 0.1, cutoff: 1800 + 1600 * e, release: 0.08 })
          else synth(g, b.lead, t, len, m, 0.1 * gain, { wave: 'sine', attack: 0.04, release: 0.3, cutoff: 3000, pan })
        })
      })
    }
    // dynamics: a hit on the first beat, a riser (and a snare roll when there are drums) into the next section
    if (sec.hit) {
      const t = start
      add(t, (g, b) => {
        impact(g, b.fx, t, 0.5)
        hat(g, b.drums, t, true, 0.7, 0)
      })
    }
    if (sec.build) {
      const rb = Math.min(sec.bars, sec.bars >= 4 ? 2 : 1)
      const t0 = end - rb * bar
      add(t0, (g, b) => riser(g, b.fx, t0, Math.min(t0 + SCORE_LONGEST - 1, end), 0.35))
      if (sec.drums) for (let q = 0; q < 8; q++) {
        const t = end - beat + (q * beat) / 8
        add(t, (g, b) => clap(g, b.drums, t, 0.15 + q * 0.06))
      }
    }
    start = end
  }
  // A stable sort keeps same-sample events in written order, so the noise draws are fixed.
  const order = events.map((x, i) => [x, i] as const).sort((a, b) => a[0].at - b[0].at || a[1] - b[1]).map(([x]) => x)
  kicks.sort((a, b) => a[0] - b[0])
  return { events: order, kicks }
}

// The track a composed score makes, `duration` seconds long (or as long as it is written, when
// duration is 0), at most SCORE_MAX_SECONDS. Same score and length, same samples. Null for a bad rate.
export function renderScore(sc: MotionScore, o: { sampleRate: number; duration: number }): Pcm | null {
  const sr = Math.round(o.sampleRate)
  if (!(sr >= 8000 && sr <= 192000)) return null
  const written = sc.sections.reduce((a, s) => a + s.bars, 0) * scoreBarSeconds(sc)
  const seconds = Math.min(SCORE_MAX_SECONDS, Number.isFinite(o.duration) && o.duration > 0 ? o.duration : written)
  const total = Math.max(1, Math.round(seconds * sr))
  const { events, kicks } = scoreEvents(sc, seconds, sr)
  const blockN = Math.round(SCORE_BLOCK * sr)
  const R = blockN + Math.round(SCORE_TAIL * sr)
  const g: Gen = { sr, n: R, wrap: true, rnd: makeRnd(mix32(parseInt(scoreKey(sc).slice(0, 8), 16) >>> 0)) }
  const b: ScoreBuses = { drums: makeBus(R), bass: makeBus(R), pad: makeBus(R), lead: makeBus(R), fx: makeBus(R) }
  const outL = new Float32Array(total), outR = new Float32Array(total)
  const beat = 60 / sc.bpm
  const echoWet = 0.45 * sc.mix.echo
  const ec = echoWet > 0 ? new StreamEcho(sr, Math.max(1, Math.floor(beat * 0.75 * sr)), 0.4, echoWet) : null
  const verbWet = 0.1 + 0.4 * sc.mix.reverb
  const vL = new StreamVerb(sr, 0, verbWet, 0.84), vR = new StreamVerb(sr, 23, verbWet, 0.84)
  const hpL = new Biquad(sr, 'hp', 28, 0.7), hpR = new Biquad(sr, 'hp', 28, 0.7)
  const pump = 0.7 * sc.mix.pump
  const reach = Math.floor(0.3 * sr)
  const kickAt = kicks.map(([t, gain]) => [Math.floor(t * sr), pump * Math.min(1, gain)] as const)
  const dip = new Float32Array(reach)
  for (let i = 0; i < reach; i++) dip[i] = Math.exp(-(i / sr) * 11)
  const eo = [0, 0]
  let next = 0
  let firstKick = 0
  for (let b0 = 0; b0 < total; b0 += blockN) {
    const b1 = Math.min(total, b0 + blockN)
    while (next < events.length && events[next].at < b1) events[next++].play(g, b)
    for (let i = b0; i < b1; i++) {
      const j = i % R
      // sidechain pump: the deepest dip of the kicks still sounding
      let duck = 1
      if (pump > 0) {
        while (firstKick < kickAt.length && kickAt[firstKick][0] + reach <= i) firstKick++
        for (let k = firstKick; k < kickAt.length && kickAt[k][0] <= i; k++) {
          const v = 1 - kickAt[k][1] * dip[i - kickAt[k][0]]
          if (v < duck) duck = v
        }
      }
      const padL = b.pad.L[j] * duck, padR = b.pad.R[j] * duck
      const bassL = b.bass.L[j] * duck, bassR = b.bass.R[j] * duck
      const leadL = b.lead.L[j] * duck, leadR = b.lead.R[j] * duck
      const dL = b.drums.L[j], dR = b.drums.R[j], fL = b.fx.L[j], fR = b.fx.R[j]
      if (ec) ec.run(leadL, leadR, eo)
      const wl = vL.run(padL * 0.6 + leadL * 0.5 + dL * 0.08 + fL * 0.3)
      const wr = vR.run(padR * 0.6 + leadR * 0.5 + dR * 0.08 + fR * 0.3)
      const l = hpL.run(dL * 0.62 + (bassL + padL + leadL + eo[0] + wl) * 1.5 + fL)
      const r = hpR.run(dR * 0.62 + (bassR + padR + leadR + eo[1] + wr) * 1.5 + fR)
      outL[i] = Math.tanh(l * 1.7) / 1.7
      outR[i] = Math.tanh(r * 1.7) / 1.7
      b.drums.L[j] = b.drums.R[j] = b.bass.L[j] = b.bass.R[j] = b.pad.L[j] = b.pad.R[j] = 0
      b.lead.L[j] = b.lead.R[j] = b.fx.L[j] = b.fx.R[j] = 0
    }
  }
  peakNormalize(outL, outR, Math.pow(10, -3 / 20))
  return { sampleRate: sr, channels: [outL, outR] }
}

function clamp(x: number, a: number, b: number): number {
  return Math.min(b, Math.max(a, x))
}
