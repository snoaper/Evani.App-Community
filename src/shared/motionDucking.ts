// Sidechain ducking for the Motion tab's offline mix (src/shared/motionAudio.ts): one sound (the
// key, e.g. the voice-over) lowers others (the targets, e.g. the music bed) while it plays. It runs
// inside the mixer, on the same samples for the preview and every export, so they sound the same.
// Pure and deterministic: no DOM, no Electron, no clock. tests/motionDucking.test.mjs.
//
// motion.json: a clip's "ducking" is true (the "Duck under voice" preset), false, or an object of
// the settings below (missing ones come from the preset; "on": false keeps them but turns it off).
// The control names, meanings and ranges follow ffmpeg's sidechaincompress filter (ideas only, no
// code), with threshold, makeup and the maximum reduction shown in dB.
//
// The chain, per distinct setting: the key's mixed signal (its clips with their own gain and fades,
// before any ducking) -> a detector (RMS over 10 ms, or peak) -> a soft-knee gain computer
// (threshold, ratio, knee) -> the reduction clamped to the maximum reduction (depth) -> attack and
// release ramps (in dB: attack is the time to reach the full depth, release the time to come back
// from it) with a hold between -> look-ahead (the curve is read that far ahead, so the music is
// already down when the voice starts; nothing is delayed) -> makeup and mix. The loudness
// normaliser runs after it, on the whole mix.
//
// Detection "span" ignores the key's level: the targets go down whenever a key clip plays, with
// raised-cosine ramps. Old motions' "duck" (the music level under a voice, 0 to 1) is exactly that
// (legacyDuck): the same samples as before this module existed.

export type DuckDetection = 'rms' | 'peak' | 'span'

export interface DuckSettings {
  key: string[] // what lowers the sound: kinds ("voice", "music", "sfx") and/or clip ids
  depth: number // dB, the most it is lowered (max reduction), -60 to 0
  threshold: number // dB, the key level where lowering starts, -60 to 0
  ratio: number // 1 to 20
  knee: number // dB, 0 to 18 (soft knee width)
  attack: number // ms, 0.01 to 2000
  release: number // ms, 0.01 to 9000
  hold: number // ms, 0 to 2000
  lookahead: number // ms, 0 to 200
  detection: DuckDetection
  makeup: number // dB, 0 to 36
  mix: number // 0 (dry) to 1 (fully ducked)
}

// "Duck under voice", the owner's pick ("Medium dip", 2026-11-06).
export const DUCK_UNDER_VOICE: Readonly<DuckSettings> = Object.freeze({
  key: ['voice'],
  depth: -14,
  threshold: -30,
  ratio: 8,
  knee: 6,
  attack: 20,
  release: 350,
  hold: 150,
  lookahead: 20,
  detection: 'rms' as DuckDetection,
  makeup: 0,
  mix: 1
})

export const DUCK_LIMITS: Record<Exclude<keyof DuckSettings, 'key' | 'detection'>, { lo: number; hi: number; label: string; unit: string }> = {
  depth: { lo: -60, hi: 0, label: 'the max reduction (depth)', unit: 'dB' },
  threshold: { lo: -60, hi: 0, label: 'the threshold', unit: 'dB' },
  ratio: { lo: 1, hi: 20, label: 'the ratio', unit: ':1' },
  knee: { lo: 0, hi: 18, label: 'the knee', unit: 'dB' },
  attack: { lo: 0.01, hi: 2000, label: 'the attack', unit: 'ms' },
  release: { lo: 0.01, hi: 9000, label: 'the release', unit: 'ms' },
  hold: { lo: 0, hi: 2000, label: 'the hold', unit: 'ms' },
  lookahead: { lo: 0, hi: 200, label: 'the look-ahead', unit: 'ms' },
  makeup: { lo: 0, hi: 36, label: 'the makeup', unit: 'dB' },
  mix: { lo: 0, hi: 1, label: 'the mix', unit: '' }
}

const NUM_KEYS = Object.keys(DUCK_LIMITS) as (keyof typeof DUCK_LIMITS)[]
const KINDS = new Set(['voice', 'music', 'sfx'])
const KEY_NAME = /^[^\u0000-\u001f]{1,64}$/
const MAX_KEYS = 32

export const duckPreset = (): DuckSettings => ({ ...DUCK_UNDER_VOICE, key: [...DUCK_UNDER_VOICE.key] })

// Old motions' "duck" level as ducking settings: down whenever a voice plays, 150 ms ramp that
// ends as the voice starts, back up over 400 ms after it ends. `level` is the exact linear level.
export function legacyDuck(level: number): { settings: DuckSettings; level: number } {
  const l = Math.min(1, Math.max(0, level))
  return {
    settings: { ...duckPreset(), detection: 'span', depth: l > 0 ? Math.max(-60, 20 * Math.log10(l)) : -60, attack: 150, lookahead: 150, hold: 150, release: 400 },
    level: l
  }
}

// A clip's "ducking" value checked: the settings (on), null (off or unusable) and plain-words problems.
export function parseDucking(raw: unknown, name: string, problems: string[]): DuckSettings | null {
  if (raw === undefined || raw === null || raw === false) return null
  if (raw === true) return duckPreset()
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push(`${name}: ducking must be true, false or a list of settings, so it isn't ducked.`)
    return null
  }
  const e = raw as Record<string, unknown>
  if (e.on !== undefined && e.on !== null && typeof e.on !== 'boolean') problems.push(`${name}: ducking "on" must be true or false, so it was taken as on.`)
  if (e.on === false) return null
  const s = duckPreset()
  if (e.key !== undefined && e.key !== null) {
    const list = Array.isArray(e.key) ? e.key : [e.key]
    const keys: string[] = []
    for (const k of list.slice(0, MAX_KEYS)) {
      const v = typeof k === 'string' ? k.trim() : ''
      if (v && KEY_NAME.test(v)) {
        const n = KINDS.has(v.toLowerCase()) ? v.toLowerCase() : v
        if (!keys.includes(n)) keys.push(n)
      }
    }
    if (keys.length) s.key = keys
    else problems.push(`${name}: the ducking key must name sounds (voice, music, sfx or a sound's id), so the voice is the key.`)
  }
  for (const k of NUM_KEYS) {
    const v = e[k]
    if (v === undefined || v === null) continue
    const L = DUCK_LIMITS[k]
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      problems.push(`${name}: ${L.label} must be a number, so ${s[k]} was used.`)
      continue
    }
    if (v < L.lo || v > L.hi) {
      const c = Math.min(L.hi, Math.max(L.lo, v))
      problems.push(`${name}: ${L.label} ${v} is outside ${L.lo} to ${L.hi}${L.unit && L.unit !== ':1' ? ` ${L.unit}` : ''}, so ${c} was used.`)
      s[k] = c
    } else s[k] = v
  }
  if (e.detection !== undefined && e.detection !== null) {
    const d = typeof e.detection === 'string' ? e.detection.trim().toLowerCase() : ''
    if (d === 'rms' || d === 'peak' || d === 'span') s.detection = d
    else problems.push(`${name}: the ducking detection must be "rms", "peak" or "span", so rms was used.`)
  }
  return s
}

// The settings as motion.json writes them (every value, so a reader sees what plays).
export function duckingJson(s: DuckSettings, on = true): Record<string, unknown> {
  const o: Record<string, unknown> = on ? {} : { on: false }
  o.key = s.key.length === 1 ? s.key[0] : [...s.key]
  for (const k of NUM_KEYS) o[k] = s[k]
  o.detection = s.detection
  return o
}

// Clips of the mix that key a target: kinds and ids in `key`, never the target itself.
export function keyMatches(key: readonly string[], clip: { id: string; kind: string }, targetId: string): boolean {
  if (clip.id === targetId) return false
  return key.includes(clip.id) || key.includes(clip.kind)
}

// The simple row (as in Audacity's Auto Duck and Premiere's ducking): depth, sensitivity and fade
// time, each mapped onto the full controls. Sensitivity 0..100 is the threshold 0..-60 dB; the
// fade time is the release, with the attack kept in the preset's proportion (20 ms to 350 ms).
const ATTACK_PER_RELEASE = DUCK_UNDER_VOICE.attack / DUCK_UNDER_VOICE.release
export const sensitivityOf = (threshold: number): number => Math.round(Math.min(100, Math.max(0, -threshold / 0.6)))
export const thresholdOf = (sensitivity: number): number => Math.round(-6 * Math.min(100, Math.max(0, sensitivity))) / 10 + 0 // + 0: never -0
export const fadeTimes = (fadeMs: number): { attack: number; release: number } => {
  const release = Math.min(DUCK_LIMITS.release.hi, Math.max(10, fadeMs))
  return { release, attack: Math.min(DUCK_LIMITS.attack.hi, Math.max(1, Math.round(release * ATTACK_PER_RELEASE * 10) / 10)) }
}

// ---------- the gain-reduction curve ----------

export const RMS_WINDOW_SECONDS = 0.01

const msSamples = (ms: number, sr: number): number => Math.max(0, Math.round((ms / 1000) * sr))

// Static gain computer: the reduction in dB (>= 0) for a key level in dB, soft knee.
export function staticReduction(levelDb: number, s: Pick<DuckSettings, 'threshold' | 'ratio' | 'knee'>): number {
  const over = levelDb - s.threshold
  const slope = 1 - 1 / Math.max(1, s.ratio)
  const w = Math.max(0, s.knee)
  if (w > 0 && 2 * Math.abs(over) <= w) {
    const x = over + w / 2
    return (slope * x * x) / (2 * w)
  }
  return over > 0 ? slope * over : 0
}

// The key's level in dB per sample: RMS over a 10 ms window (stereo power averaged) or the peak.
export function keyLevel(left: Float32Array, right: Float32Array, sr: number, detection: 'rms' | 'peak'): Float32Array {
  const n = left.length
  const out = new Float32Array(n)
  if (detection === 'peak') {
    for (let i = 0; i < n; i++) {
      const p = Math.max(Math.abs(left[i]), Math.abs(right[i]))
      out[i] = p > 1e-10 ? 20 * Math.log10(p) : -200
    }
    return out
  }
  const w = Math.max(1, Math.round(RMS_WINDOW_SECONDS * sr))
  let sum = 0
  for (let i = 0; i < n; i++) {
    sum += (left[i] * left[i] + right[i] * right[i]) / 2
    if (i >= w) sum -= (left[i - w] * left[i - w] + right[i - w] * right[i - w]) / 2
    const ms = Math.max(0, sum / Math.min(i + 1, w))
    out[i] = ms > 1e-20 ? 10 * Math.log10(ms) : -200
  }
  return out
}

// The smoothed reduction in dB (>= 0) per output sample, for a key level curve. The ramps move at
// |depth|/attack and |depth|/release dB per sample; hold keeps the reduction after the key falls.
// Look-ahead: sample i gets the reduction of sample i + lookahead.
export function reductionCurve(level: Float32Array, s: DuckSettings, sr: number): Float32Array {
  const n = level.length
  const out = new Float32Array(n)
  const max = Math.max(0, -s.depth)
  if (!n || max <= 0) return out
  const up = max / Math.max(1, (s.attack / 1000) * sr)
  const down = max / Math.max(1, (s.release / 1000) * sr)
  const holdN = msSamples(s.hold, sr)
  const raw = new Float32Array(n)
  let cur = 0
  let held = 0
  for (let i = 0; i < n; i++) {
    const want = Math.min(max, staticReduction(level[i], s))
    if (want >= cur) {
      cur = Math.min(want, cur + up)
      held = holdN
    } else if (held > 0) held--
    else cur = Math.max(want, cur - down)
    raw[i] = cur
  }
  const la = msSamples(s.lookahead, sr)
  for (let i = 0; i < n; i++) out[i] = raw[Math.min(n - 1, i + la)]
  return out
}

// "span": 0..1 per sample, 1 while any key clip plays (look-ahead, attack, hold and release as
// raised-cosine ramps). With attack = look-ahead = hold it is the old duck's envelope exactly.
export function spanEnvelope(spans: { startSample: number; endSample: number }[], total: number, s: Pick<DuckSettings, 'attack' | 'release' | 'hold' | 'lookahead'>, sr: number): Float32Array {
  const env = new Float32Array(total)
  const att = Math.max(1, Math.round((s.attack / 1000) * sr))
  const rel = Math.max(1, Math.round((s.release / 1000) * sr))
  const la = msSamples(s.lookahead, sr)
  const hold = msSamples(s.hold, sr)
  for (const v of spans) {
    const start = v.startSample - la
    for (let i = Math.max(0, start), e = Math.min(total, start + att); i < e; i++) {
      const g = 0.5 - 0.5 * Math.cos((Math.PI * (i - start)) / att)
      if (g > env[i]) env[i] = g
    }
    const full = Math.max(0, start + att)
    const b = Math.min(total, v.endSample + hold - la)
    if (b > full) env.fill(1, full, b)
    const from = v.endSample + hold - la
    for (let i = Math.max(0, from), e = Math.min(total, from + rel); i < e; i++) {
      const g = 0.5 + 0.5 * Math.cos((Math.PI * (i - from)) / rel)
      if (g > env[i]) env[i] = g
    }
  }
  return env
}

// The reduction meter's numbers: the largest reduction (dB, >= 0) in each step of `stepSeconds`.
export function meterBuckets(reductionDb: (i: number) => number, total: number, sr: number, stepSeconds = 0.02): Float32Array {
  const step = Math.max(1, Math.round(stepSeconds * sr))
  const out = new Float32Array(Math.ceil(total / step))
  for (let b = 0; b < out.length; b++) {
    let m = 0
    for (let i = b * step, e = Math.min(total, i + step); i < e; i += 8) {
      const v = reductionDb(i)
      if (v > m) m = v
    }
    out[b] = m
  }
  return out
}

// ---------- motion.json edits (the Motion tab's Ducking box) ----------

export interface DuckingChange {
  targets: string[] // clip ids that get these settings
  ducking: DuckSettings | null // null: ducking off on the targets
  keepOff?: boolean // with null: keep the settings, marked "on": false
  clear?: string[] // clip ids whose ducking is removed (no longer targets)
}

// motion.json's audio list with the change applied. An old "duck" level on a changed clip goes
// (the new settings replace it). Unknown ids are left alone. Returns the ids it changed.
export function applyDucking(audio: unknown, c: DuckingChange): { audio: unknown[]; changed: string[] } {
  const list = Array.isArray(audio) ? audio.map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? { ...(x as Record<string, unknown>) } : x)) : []
  const changed: string[] = []
  const targets = new Set(c.targets)
  const clear = new Set((c.clear ?? []).filter((id) => !targets.has(id)))
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    const id = typeof o.id === 'string' ? o.id.trim() : ''
    if (!id) continue
    if (targets.has(id)) {
      if (c.ducking) o.ducking = duckingJson(c.ducking)
      else if (c.keepOff && o.ducking && typeof o.ducking === 'object') o.ducking = { ...(o.ducking as Record<string, unknown>), on: false }
      else delete o.ducking
      delete o.duck
      changed.push(id)
    } else if (clear.has(id) && (o.ducking !== undefined || o.duck !== undefined)) {
      delete o.ducking
      delete o.duck
      changed.push(id)
    }
  }
  return { audio: list, changed }
}
