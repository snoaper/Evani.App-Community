// Evani.motion Audio's deterministic maths (shared/motionSong*.ts): the numbers every instrument
// and effect is built from, written so two renders of the same song give the same bits on any PC.
// ECMAScript leaves Math.exp, Math.log, Math.pow and Math.tanh implementation-defined, so they are
// never used on the audio path: powers of two come from a polynomial (exp2), loudness from it, and
// soft clipping is a rational curve. Math.sin and Math.cos (fdlibm in V8) are only read once, to
// fill tables. Randomness is a seeded PRNG (mulberry32), never Math.random. Pure: no DOM, no Node.
// tests/motionSong.test.mjs.

// 2^x for any x, from an integer power of two times a degree-8 series on [-0.5, 0.5] (relative
// error below 1e-9, far under a 24-bit sample's step). Plain + and *: the same bits everywhere.
export function exp2(x: number): number {
  if (!(x > -1022)) return 0
  if (x > 1023) return Infinity
  const i = Math.round(x)
  const f = x - i
  // e^(f ln 2) as its series to the 8th power
  const p =
    1 +
    f *
      (0.6931471805599453 +
        f *
          (0.2402265069591007 +
            f *
              (0.05550410866482158 +
                f * (0.009618129107628477 + f * (0.0013333558146428443 + f * (0.00015403530393381606 + f * (0.000015252733804059841 + f * 0.0000013215486790144309)))))))
  return p * pow2int(i)
}

// 2^i for whole i, exactly (repeated doubling of 1 is exact in binary floating point).
function pow2int(i: number): number {
  let r = 1
  if (i >= 0) {
    let b = 2
    let k = i
    while (k > 0) {
      if (k & 1) r *= b
      b *= b
      k >>= 1
    }
    return r
  }
  let b = 0.5
  let k = -i
  while (k > 0) {
    if (k & 1) r *= b
    b *= b
    k >>= 1
  }
  return r
}

// log2(x) for x > 0: x split into m * 2^e (m in [1, 2), by exact halving and doubling), then
// log2(m) from the atanh series in z = (m - 1) / (m + 1) (|z| <= 1/3; 14 terms reach 1e-15).
export function log2(x: number): number {
  if (!(x > 0)) return -Infinity
  if (x === Infinity) return Infinity
  let e = 0
  let m = x
  while (m >= 2) {
    m *= 0.5
    e++
  }
  while (m < 1) {
    m *= 2
    e--
  }
  const z = (m - 1) / (m + 1)
  const z2 = z * z
  let term = z
  let sum = 0
  for (let k = 1; k <= 29; k += 2) {
    sum += term / k
    term *= z2
  }
  return e + sum * 2.8853900817779268 // 2 / ln 2
}

const LOG2_10_OVER_20 = 0.16609640474436813 // log2(10) / 20
export const dbToGain = (db: number): number => exp2(db * LOG2_10_OVER_20)
// A MIDI note's frequency (69 is A4 = 440 Hz).
export const mtof = (m: number): number => 440 * exp2((m - 69) / 12)
// A semitone shift as a speed ratio.
export const semis = (s: number): number => exp2(s / 12)
// A one-pole smoothing coefficient for a time constant of `seconds` (exp(-1 / (seconds * sr))).
export const onePole = (seconds: number, sr: number): number => (seconds > 0 ? exp2(-1.4426950408889634 / (seconds * sr)) : 0)

// A smooth saturator in [-1, 1]: a rational tanh-like curve, exact arithmetic only.
export function softClip(x: number): number {
  if (x > 3) return 1
  if (x < -3) return -1
  const x2 = x * x
  return (x * (27 + x2)) / (27 + 9 * x2)
}

// ---- tables ----

export const SINE_SIZE = 4096
const SINE = new Float64Array(SINE_SIZE + 1)
for (let i = 0; i <= SINE_SIZE; i++) SINE[i] = Math.sin((2 * Math.PI * i) / SINE_SIZE)
// sin(2π·phase), phase in cycles (any real), from the table with linear interpolation.
export function sinT(phase: number): number {
  const p = phase - Math.floor(phase)
  const x = p * SINE_SIZE
  const i = x | 0
  const f = x - i
  return SINE[i] + (SINE[i + 1] - SINE[i]) * f
}
export const cosT = (phase: number): number => sinT(phase + 0.25)
// tan(π·x) for x in [0, 0.5): the state-variable filter's prewarp, from the sine table.
export function tanPi(x: number): number {
  const c = cosT(x / 2)
  return c > 1e-9 ? sinT(x / 2) / c : 1e9
}

// ---- seeded randomness ----

export interface Rng {
  next(): number // [0, 1)
  bi(): number // [-1, 1)
  int(n: number): number // 0..n-1
  state(): number
}

export function makeRng(seed: number): Rng {
  let a = seed >>> 0
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, bi: () => next() * 2 - 1, int: (n: number) => Math.floor(next() * n), state: () => a }
}

// A string's 32-bit hash (FNV-1a), to seed per-track and per-note randomness from names.
export function hash32(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}
export const mixSeed = (a: number, b: number): number => {
  let h = (a ^ Math.imul(b, 0x9e3779b1)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

// ---- notes and times (Tone.js-style names, so the AI writes them right first time) ----

const PC: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }
export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

// "C#4" / "Bb2" / "e-1" / 61 -> a MIDI note (C4 = 60), or null.
export function noteNumber(x: unknown): number | null {
  if (typeof x === 'number') return Number.isInteger(x) && x >= 0 && x <= 127 ? x : null
  if (typeof x !== 'string') return null
  const m = /^([A-Ga-g])(#{1,2}|b{1,2}|s)?(-1|[0-9])$/.exec(x.trim())
  if (!m) return null
  const acc = m[2] ?? ''
  const shift = acc === 's' ? 1 : acc.startsWith('#') ? acc.length : -acc.length
  const n = PC[m[1].toLowerCase()] + shift + 12 * (Number(m[3]) + 1)
  return n >= 0 && n <= 127 ? n : null
}
export const noteName = (m: number): string => `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`

// A time or length in beats (quarter notes), Tone.js style: "4n" (a beat), "8n", "16n", "2n",
// "1n" (4 beats), "1m" / "2m" (bars), a "t" triplet or "." dotted suffix, "bars:beats:sixteenths"
// ("1:2:0"), or a plain number of beats. Null when it can't be read.
export function beatsOf(x: unknown, beatsPerBar: number): number | null {
  if (typeof x === 'number') return Number.isFinite(x) ? x : null
  if (typeof x !== 'string') return null
  const s = x.trim()
  let m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)(?::(\d+(?:\.\d+)?))?$/.exec(s)
  if (m) return Number(m[1]) * beatsPerBar + Number(m[2]) + (m[3] ? Number(m[3]) / 4 : 0)
  m = /^(\d+)(n|m)(t|\.)?$/.exec(s)
  if (m) {
    const k = Number(m[1])
    if (!(k > 0)) return null
    let b = m[2] === 'm' ? k * beatsPerBar : 4 / k
    if (m[3] === 't') b *= 2 / 3
    else if (m[3] === '.') b *= 1.5
    return b
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  return null
}

// Seconds to the sample they start on, at the mix rate: the one rule shared with the video's
// frames (frame f of an fps video starts at round(f * sr / fps)).
export const sampleAt = (seconds: number, sr: number): number => Math.round(seconds * sr)
export const frameSample = (frame: number, fps: number, sr: number): number => Math.round((frame * sr) / fps)
