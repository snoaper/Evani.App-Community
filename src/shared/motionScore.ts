// A music score the Motion AI writes for one video, checked strictly before anything plays it
// (motionAudio.ts renderScore plays it through the built-in synth; tests/motionScore.test.mjs).
// Ideas only (no code) from synaesthesia, LoFi Engine and Scribbletune (MIT): scale-step pitches,
// named patterns and a section list (.vibedeck/research/2026-10-24-varied-content-aware-music-...).
//
// Where it lives: motion.json's music clip, as "score", next to the preset, bpm and seed the
// picker chose (shared/motionMusic.ts). A valid score plays; a missing or broken one leaves the
// picked style playing, and the problems say why in plain words. Motions without a score are
// untouched.
//
// The format (every part optional unless marked):
//   key ("D", "F#", "Bb"; required), mode (ionian/major, dorian, phrygian, lydian, mixolydian,
//   aeolian/minor; required), bpm (60..200; required), meter ("4/4", "3/4", "6/8"...),
//   style (the closest built-in style: it counts for "recent videos" and "Not this music"),
//   reason (one sentence: why it fits this video), instruments { pad, bass, lead, drums },
//   mix { reverb, echo, swing, pump } (0..1 each, kept in safe ranges),
//   patterns { name: { type: drums | bass | melody, bars (1..4), notes or drum lanes } },
//   sections [{ name, bars, chords ["I", "V", "vi", "IV"], chordBars, drums, bass, melody (pattern
//   names), energy (0..1), build (a riser into the next section), hit (a hit on its first beat) }].
// Pitches are scale steps, never note names, so every note is in key: a melody's n counts from the
// key's tonic (0 tonic, 2 the third, 4 the fifth, 7 the octave up, -1 the step below); a bass
// line's n counts from the current chord's root (0 root, 2 third, 4 fifth, 7 octave). Steps are
// sixteenths: a 4/4 bar has 16 (0..15), a 3/4 or 6/8 bar 12.
//
// Strict: one thing wrong and the whole score is refused (never half a score). Sizes are capped
// before anything is walked, so a huge or deep score can't stall the tab.
// Pure: no DOM, no Node, no Electron.

import type { MusicMode } from './motionAudio'
import { MOTION_MAX_SECONDS } from './motionTime'

export const SCORE_MAX_JSON = 48 * 1024 // characters of the score as JSON
export const SCORE_MAX_SECTIONS = 24
export const SCORE_MAX_SECTION_BARS = 64
export const SCORE_MAX_BARS = 256 // written, all sections together
export const SCORE_MAX_PATTERNS = 24
export const SCORE_MAX_PATTERN_BARS = 4
export const SCORE_MAX_NOTES = 64 // per pattern
export const SCORE_MAX_HITS = 64 // per drum lane
export const SCORE_MAX_CHORDS = 16 // per section
export const SCORE_MIN_BPM = 60
export const SCORE_MAX_BPM = 200
export const SCORE_MAX_SECONDS = MOTION_MAX_SECONDS // the longest a score renders (a motion's longest)
const MAX_SAME_STEP = 3 // notes starting together in one pattern (a melody may double a note, not stack a cluster)
const MAX_VOICES = 2 // a pattern's notes may sound on average at most two at a time (keeps rendering quick)
const MAX_NODES = 6000 // every value in the score, counted before it is read
const MAX_DEPTH = 7

export const PAD_VOICES = ['warm', 'glass', 'dark', 'strings', 'none'] as const
export const BASS_VOICES = ['synth', 'round', 'sub', 'pluck', 'none'] as const
export const LEAD_VOICES = ['pluck', 'mallet', 'bell', 'square', 'saw', 'soft', 'none'] as const
export const DRUM_KITS = ['punchy', 'soft', 'deep', 'tight'] as const
export const DRUM_LANES = ['kick', 'snare', 'hat', 'open', 'shaker'] as const
export type PadVoice = (typeof PAD_VOICES)[number]
export type BassVoice = (typeof BASS_VOICES)[number]
export type LeadVoice = (typeof LEAD_VOICES)[number]
export type DrumKit = (typeof DRUM_KITS)[number]
export type DrumLane = (typeof DRUM_LANES)[number]

const MODE_NAMES: Record<string, MusicMode> = {
  ionian: 'ionian', major: 'ionian', dorian: 'dorian', phrygian: 'phrygian', lydian: 'lydian',
  mixolydian: 'mixolydian', aeolian: 'aeolian', minor: 'aeolian'
}
const NOTE_PC: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }
const KEY_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']
const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii']
const METERS: Record<string, number> = { '2/4': 8, '3/4': 12, '4/4': 16, '5/4': 20, '6/8': 12, '7/8': 14, '9/8': 18, '12/8': 24 }

export interface ScoreNote {
  s: number // step (sixteenth) inside the pattern
  l: number // length in steps
  n: number // scale steps (melody: from the tonic; bass: from the chord's root)
  v: number // velocity 0..1
}
export interface ScoreHit {
  s: number
  v: number
}
export interface ScorePattern {
  type: 'drums' | 'bass' | 'melody'
  bars: number
  notes: ScoreNote[] // bass and melody
  lanes: Partial<Record<DrumLane, ScoreHit[]>> // drums
}
export interface ScoreChord {
  d: number // scale degree 0..6
  seventh: boolean
}
export interface ScoreSection {
  name: string
  bars: number
  chords: ScoreChord[]
  chordBars: number // bars each chord lasts: 0.5, 1, 2 or 4
  drums: string | null
  bass: string | null
  melody: string | null
  energy: number
  build: boolean
  hit: boolean
}
export interface MotionScore {
  tonic: number // pitch class 0..11
  keyName: string // "D"
  mode: MusicMode
  bpm: number
  meter: string // "4/4"
  stepsPerBar: number
  style?: string
  reason: string
  instruments: { pad: PadVoice; bass: BassVoice; lead: LeadVoice; drums: DrumKit }
  mix: { reverb: number; echo: number; swing: number; pump: number }
  patterns: Record<string, ScorePattern>
  sections: ScoreSection[]
}

export type ScoreResult = { ok: true; score: MotionScore } | { ok: false; problems: string[] }

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const short = (x: unknown, n = 40): string => String(typeof x === 'string' ? x : JSON.stringify(x) ?? '').replace(/\s+/g, ' ').slice(0, n)
const PATTERN_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/

// Counts every value (and the text) without recursing past MAX_DEPTH, so the real checks only ever
// walk something small.
function sizeOk(raw: unknown): string | null {
  let nodes = 0
  let chars = 0
  const stack: [unknown, number][] = [[raw, 0]]
  while (stack.length) {
    const [x, depth] = stack.pop() as [unknown, number]
    if (++nodes > MAX_NODES) return `it has more than ${MAX_NODES} values`
    if (depth > MAX_DEPTH) return `it is nested more than ${MAX_DEPTH} levels deep`
    if (typeof x === 'string') chars += x.length + 2
    else if (typeof x === 'number' || typeof x === 'boolean' || x === null) chars += 6
    else if (Array.isArray(x)) {
      if (x.length > MAX_NODES) return 'one of its lists is far too long'
      chars += 2
      for (const y of x) stack.push([y, depth + 1])
    } else if (typeof x === 'object') {
      const keys = Object.keys(x as object)
      if (keys.length > 200) return 'one of its parts has far too many entries'
      chars += 2
      for (const k of keys) {
        chars += k.length + 3
        stack.push([(x as Record<string, unknown>)[k], depth + 1])
      }
    } else return 'it holds something that isn’t JSON'
    if (chars > SCORE_MAX_JSON) return `it is longer than ${Math.round(SCORE_MAX_JSON / 1024)} KB`
  }
  return null
}

// Checks a score as written in motion.json. Every problem is named (up to 8), in plain words.
// `styles`: the built-in music style names a score's "style" may name (motionAudio's music presets).
export function parseScore(raw: unknown, o: { styles?: readonly string[] } = {}): ScoreResult {
  const problems: string[] = []
  const bad = (msg: string): void => {
    if (problems.length < 8) problems.push(msg)
  }
  if (!isObj(raw)) return { ok: false, problems: ['The score must be an object ({ key, mode, bpm, patterns, sections }).'] }
  const big = sizeOk(raw)
  if (big) return { ok: false, problems: [`The score is too big: ${big}.`] }

  // key and mode
  let tonic = 0
  const keyM = typeof raw.key === 'string' ? /^\s*([A-Ga-g])\s*(#|b|♯|♭)?\s*$/.exec(raw.key) : null
  if (!keyM) bad(`key must be a note name such as "D", "F#" or "Bb" (it was ${short(raw.key)}).`)
  else tonic = (NOTE_PC[keyM[1].toLowerCase()] + (keyM[2] === '#' || keyM[2] === '♯' ? 1 : keyM[2] ? -1 : 0) + 12) % 12
  const mode = typeof raw.mode === 'string' ? MODE_NAMES[raw.mode.trim().toLowerCase()] : undefined
  if (!mode) bad(`mode must be one of major, minor, ionian, dorian, phrygian, lydian, mixolydian or aeolian (it was ${short(raw.mode)}).`)
  const bpm = raw.bpm
  if (typeof bpm !== 'number' || !Number.isFinite(bpm) || bpm < SCORE_MIN_BPM || bpm > SCORE_MAX_BPM) bad(`bpm must be a number from ${SCORE_MIN_BPM} to ${SCORE_MAX_BPM} (it was ${short(bpm)}).`)
  let meter = '4/4'
  if (raw.meter !== undefined) {
    if (typeof raw.meter === 'string' && METERS[raw.meter.replace(/\s+/g, '')]) meter = raw.meter.replace(/\s+/g, '')
    else bad(`meter must be one of ${Object.keys(METERS).join(', ')} (it was ${short(raw.meter)}).`)
  }
  const stepsPerBar = METERS[meter]
  let style: string | undefined
  if (raw.style !== undefined) {
    const v = typeof raw.style === 'string' ? raw.style.trim().toLowerCase() : ''
    if (/^[a-z][a-z-]{1,19}$/.test(v) && (!o.styles || o.styles.includes(v))) style = v
    else bad(`style must be the name of the closest built-in music style${o.styles ? ` (${o.styles.join(', ')})` : ''} (it was ${short(raw.style)}).`)
  }
  let reason = ''
  if (raw.reason !== undefined) {
    if (typeof raw.reason === 'string') reason = raw.reason.replace(/\s+/g, ' ').trim().slice(0, 300)
    else bad('reason must be a sentence (text).')
  }

  // instruments and mix
  const instruments: MotionScore['instruments'] = { pad: 'warm', bass: 'round', lead: 'pluck', drums: 'punchy' }
  if (raw.instruments !== undefined) {
    if (!isObj(raw.instruments)) bad('instruments must be an object: { pad, bass, lead, drums }.')
    else {
      const ins = raw.instruments
      const one = <T extends string>(key: keyof MotionScore['instruments'], list: readonly T[]): void => {
        if (ins[key] === undefined) return
        const v = typeof ins[key] === 'string' ? (ins[key] as string).trim().toLowerCase() : ''
        if ((list as readonly string[]).includes(v)) (instruments as Record<string, string>)[key] = v
        else bad(`instruments.${key} must be one of ${list.join(', ')} (it was ${short(ins[key])}).`)
      }
      one('pad', PAD_VOICES)
      one('bass', BASS_VOICES)
      one('lead', LEAD_VOICES)
      one('drums', DRUM_KITS)
    }
  }
  const mix: MotionScore['mix'] = { reverb: 0.28, echo: 0.2, swing: 0, pump: 0.3 }
  if (raw.mix !== undefined) {
    if (!isObj(raw.mix)) bad('mix must be an object: { reverb, echo, swing, pump }, each 0 to 1.')
    else
      for (const key of ['reverb', 'echo', 'swing', 'pump'] as const) {
        const v = raw.mix[key]
        if (v === undefined) continue
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) bad(`mix.${key} must be a number from 0 to 1 (it was ${short(v)}).`)
        else mix[key] = v
      }
  }

  // patterns
  const patterns: Record<string, ScorePattern> = {}
  if (!isObj(raw.patterns)) bad('patterns must be an object of named patterns ({ "beat": { "type": "drums", ... } }).')
  else {
    const names = Object.keys(raw.patterns)
    if (names.length > SCORE_MAX_PATTERNS) bad(`There are ${names.length} patterns; at most ${SCORE_MAX_PATTERNS}.`)
    for (const name of names.slice(0, SCORE_MAX_PATTERNS)) {
      const p = raw.patterns[name]
      const where = `Pattern "${short(name, 24)}"`
      if (!PATTERN_NAME.test(name)) {
        bad(`${where}: a pattern name is a letter then letters, digits, - or _ (up to 24).`)
        continue
      }
      if (!isObj(p)) {
        bad(`${where} must be an object with a type (drums, bass or melody).`)
        continue
      }
      const type = p.type
      if (type !== 'drums' && type !== 'bass' && type !== 'melody') {
        bad(`${where}: type must be drums, bass or melody (it was ${short(type)}).`)
        continue
      }
      let bars = 1
      if (p.bars !== undefined) {
        if (typeof p.bars !== 'number' || !Number.isInteger(p.bars) || p.bars < 1 || p.bars > SCORE_MAX_PATTERN_BARS) {
          bad(`${where}: bars must be a whole number from 1 to ${SCORE_MAX_PATTERN_BARS}.`)
          continue
        }
        bars = p.bars
      }
      const steps = bars * stepsPerBar
      const stepOk = (s: unknown): s is number => typeof s === 'number' && Number.isInteger(s) && s >= 0 && s < steps
      const velOf = (v: unknown, at: string): number | null => {
        if (v === undefined) return 0.8
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
          bad(`${where}: ${at} velocity v must be from 0 to 1.`)
          return null
        }
        return v
      }
      const pat: ScorePattern = { type, bars, notes: [], lanes: {} }
      if (type === 'drums') {
        let any = false
        for (const lane of DRUM_LANES) {
          const list = p[lane]
          if (list === undefined) continue
          if (!Array.isArray(list) || list.length > SCORE_MAX_HITS) {
            bad(`${where}: ${lane} must be a list of up to ${SCORE_MAX_HITS} steps.`)
            continue
          }
          const hits: ScoreHit[] = []
          for (const h of list) {
            const s = typeof h === 'number' ? h : isObj(h) ? h.s : undefined
            if (!stepOk(s)) {
              bad(`${where}: ${lane} has the step ${short(s)}; steps are whole numbers from 0 to ${steps - 1}.`)
              break
            }
            const v = velOf(isObj(h) ? h.v : undefined, `a ${lane} hit's`)
            if (v === null) break
            hits.push({ s, v })
          }
          // One hit per step in a lane (the loudest), so a lane can't pile hits on one spot.
          const byStep = new Map<number, number>()
          for (const h of hits) byStep.set(h.s, Math.max(byStep.get(h.s) ?? 0, h.v))
          pat.lanes[lane] = [...byStep].map(([s, v]) => ({ s, v })).sort((a, b) => a.s - b.s)
          any = any || hits.length > 0
        }
        for (const k of Object.keys(p)) if (k !== 'type' && k !== 'bars' && !(DRUM_LANES as readonly string[]).includes(k)) bad(`${where}: "${short(k, 20)}" isn't a drum lane; the lanes are ${DRUM_LANES.join(', ')}.`)
        if (!any) bad(`${where} has no drum hits.`)
      } else {
        const notes = p.notes
        if (!Array.isArray(notes) || notes.length === 0 || notes.length > SCORE_MAX_NOTES) {
          bad(`${where}: notes must be a list of 1 to ${SCORE_MAX_NOTES} notes ({ "s": step, "l": length, "n": scale step }).`)
          continue
        }
        const lo = -7, hi = 14
        for (const nt of notes) {
          if (!isObj(nt)) {
            bad(`${where}: every note is an object { "s", "l", "n", "v" }.`)
            break
          }
          if (!stepOk(nt.s)) {
            bad(`${where}: a note starts at step ${short(nt.s)}; steps are whole numbers from 0 to ${steps - 1}.`)
            break
          }
          const l = nt.l === undefined ? 1 : nt.l
          if (typeof l !== 'number' || !Number.isInteger(l) || l < 1 || l > Math.min(64, steps)) {
            bad(`${where}: a note's length l must be a whole number of steps from 1 to ${Math.min(64, steps)}.`)
            break
          }
          if (typeof nt.n !== 'number' || !Number.isInteger(nt.n) || nt.n < lo || nt.n > hi) {
            bad(`${where}: a note's n (scale steps) must be a whole number from ${lo} to ${hi} (it was ${short(nt.n)}).`)
            break
          }
          const v = velOf(nt.v, "a note's")
          if (v === null) break
          pat.notes.push({ s: nt.s, l, n: nt.n, v })
        }
        pat.notes.sort((a, b) => a.s - b.s || a.n - b.n || a.l - b.l || a.v - b.v)
        const sounding = pat.notes.reduce((a, x) => a + x.l, 0)
        if (sounding > steps * MAX_VOICES) bad(`${where}: its notes add up to ${sounding} steps of sound in ${steps} steps; at most ${MAX_VOICES} notes may sound at once on average, so shorten or thin them.`)
        const starts = new Map<number, number>()
        for (const x of pat.notes) starts.set(x.s, (starts.get(x.s) ?? 0) + 1)
        if ([...starts.values()].some((k) => k > MAX_SAME_STEP)) bad(`${where}: at most ${MAX_SAME_STEP} notes may start on the same step.`)
        if (type === 'melody' && pat.notes.length) {
          const ns = pat.notes.map((x) => x.n)
          if (Math.max(...ns) - Math.min(...ns) > 11) bad(`${where}: the melody spans more than 11 scale steps; keep it within about an octave and a half so it stays singable.`)
        }
      }
      patterns[name] = pat
    }
  }

  // sections
  const sections: ScoreSection[] = []
  if (!Array.isArray(raw.sections) || raw.sections.length === 0 || raw.sections.length > SCORE_MAX_SECTIONS) bad(`sections must be a list of 1 to ${SCORE_MAX_SECTIONS} sections.`)
  else {
    let total = 0
    raw.sections.forEach((sec, i) => {
      const where = `Section ${i + 1}`
      if (!isObj(sec)) return bad(`${where} must be an object { name, bars, chords, ... }.`)
      const name = typeof sec.name === 'string' && sec.name.trim() ? sec.name.replace(/\s+/g, ' ').trim().slice(0, 24) : `part ${i + 1}`
      const w = `${where} ("${name}")`
      const bars = sec.bars
      if (typeof bars !== 'number' || !Number.isInteger(bars) || bars < 1 || bars > SCORE_MAX_SECTION_BARS) return bad(`${w}: bars must be a whole number from 1 to ${SCORE_MAX_SECTION_BARS}.`)
      total += bars
      const chords: ScoreChord[] = []
      if (!Array.isArray(sec.chords) || sec.chords.length === 0 || sec.chords.length > SCORE_MAX_CHORDS) return bad(`${w}: chords must be a list of 1 to ${SCORE_MAX_CHORDS} chords such as "I", "vi", "IV", "V7".`)
      for (const c of sec.chords) {
        const ch = chordOf(c)
        if (!ch) return bad(`${w}: "${short(c, 12)}" isn't a chord; write a roman numeral I to VII (any case, optional 7), or a number 1 to 7.`)
        chords.push(ch)
      }
      let chordBars = 1
      if (sec.chordBars !== undefined) {
        if (sec.chordBars !== 0.5 && sec.chordBars !== 1 && sec.chordBars !== 2 && sec.chordBars !== 4) return bad(`${w}: chordBars must be 0.5, 1, 2 or 4.`)
        chordBars = sec.chordBars
      }
      const ref = (key: 'drums' | 'bass' | 'melody'): string | null | false => {
        const v = sec[key]
        if (v === undefined || v === null || v === '') return null
        if (typeof v !== 'string' || !patterns[v]) {
          bad(`${w}: ${key} names the pattern ${short(v, 24)}, which isn't in patterns.`)
          return false
        }
        if (patterns[v].type !== key) {
          bad(`${w}: ${key} names "${v}", which is a ${patterns[v].type} pattern.`)
          return false
        }
        return v
      }
      const drums = ref('drums'), bass = ref('bass'), melody = ref('melody')
      if (drums === false || bass === false || melody === false) return
      let energy = 0.7
      if (sec.energy !== undefined) {
        if (typeof sec.energy !== 'number' || !Number.isFinite(sec.energy) || sec.energy < 0 || sec.energy > 1) return bad(`${w}: energy must be from 0 to 1.`)
        energy = sec.energy
      }
      const flag = (key: 'build' | 'hit'): boolean | null => {
        const v = sec[key] ?? (key === 'hit' ? sec.drop : undefined)
        if (v === undefined) return false
        if (typeof v !== 'boolean') {
          bad(`${w}: ${key} must be true or false.`)
          return null
        }
        return v
      }
      const build = flag('build'), hit = flag('hit')
      if (build === null || hit === null) return
      sections.push({ name, bars, chords, chordBars, drums, bass, melody, energy, build, hit })
    })
    if (total > SCORE_MAX_BARS) bad(`The sections add up to ${total} bars; at most ${SCORE_MAX_BARS}.`)
  }

  if (problems.length || !mode || typeof bpm !== 'number') return { ok: false, problems: problems.length ? problems : ['The score could not be read.'] }
  const score: MotionScore = {
    tonic,
    keyName: KEY_NAMES[tonic],
    mode,
    bpm: Math.round(bpm * 100) / 100,
    meter,
    stepsPerBar,
    ...(style ? { style } : {}),
    reason,
    instruments,
    mix,
    patterns,
    sections
  }
  return { ok: true, score }
}

function chordOf(c: unknown): ScoreChord | null {
  if (typeof c === 'number') return Number.isInteger(c) && c >= 1 && c <= 7 ? { d: c - 1, seventh: false } : null
  if (typeof c !== 'string') return null
  const m = /^\s*(vii|vi|v|iv|iii|ii|i|[1-7])\s*(maj7|m7|7)?\s*(°|o|dim|\+|aug)?\s*$/i.exec(c)
  if (!m) return null
  const d = /^[1-7]$/.test(m[1]) ? Number(m[1]) - 1 : ROMAN.indexOf(m[1].toLowerCase())
  return d >= 0 ? { d, seventh: !!m[2] } : null
}

// Seconds per bar, and the sections in play order filling `duration`: when the written score is
// shorter than the video, its middle (everything between an intro and an outro) repeats before
// the outro. Never more than SCORE_MAX_SECONDS.
export function scoreBarSeconds(s: Pick<MotionScore, 'bpm' | 'stepsPerBar'>): number {
  return (s.stepsPerBar * 15) / s.bpm
}

export function scoreArrangement(s: MotionScore, duration: number): ScoreSection[] {
  const bar = scoreBarSeconds(s)
  const secs = (list: ScoreSection[]): number => list.reduce((a, x) => a + x.bars * bar, 0)
  const want = Math.min(SCORE_MAX_SECONDS, Number.isFinite(duration) && duration > 0 ? duration : 0)
  const list = s.sections
  if (secs(list) >= want) return [...list]
  const n = list.length
  const intro = n > 2 && /intro/i.test(list[0].name) ? 1 : 0
  const outro = n - intro > 1 && /outro|end|ending/i.test(list[n - 1].name) ? 1 : 0
  const middle = list.slice(intro, n - outro)
  const block = middle.length ? middle : list
  const head = list.slice(0, intro)
  const tail = list.slice(n - outro)
  const out = [...head, ...middle]
  const blockSecs = secs(block)
  while (secs(out) + secs(tail) < want && blockSecs > 0 && secs(out) < SCORE_MAX_SECONDS) out.push(...block)
  return [...out, ...tail]
}

// One plain line about a score: "D dorian, 72 bpm, 4/4, bell lead, glass pad, 3 sections".
export function scoreSummary(s: MotionScore): string {
  const ins = s.instruments
  const parts = [`${s.keyName} ${s.mode}`, `${Math.round(s.bpm)} bpm`]
  if (s.meter !== '4/4') parts.push(s.meter)
  if (ins.lead !== 'none') parts.push(`${ins.lead} lead`)
  if (ins.pad !== 'none') parts.push(`${ins.pad} pad`)
  const drums = s.sections.some((x) => x.drums)
  parts.push(drums ? `${ins.drums} drums` : 'no drums')
  parts.push(`${s.sections.length} section${s.sections.length === 1 ? '' : 's'}`)
  return parts.join(', ')
}

// The score's identity (same score, same key): the cache key of its audio and what the music book
// remembers. Its canonical JSON hashed, so spacing or key order in motion.json doesn't matter.
export function scoreKey(s: MotionScore): string {
  const text = JSON.stringify(s, (_k, v) => (isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v))
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ c, 0x85ebca6b)
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'))
}

// The Motion AI's guide to writing a score (constant text: it is part of MOTION_SYSTEM, which the
// prompt cache keys on, so no numbers that change).
export const MOTION_SCORE_GUIDE = `Composing the music: every new video gets an original piece you write for it, as a "score" on motion.json's music clip (keep that clip's preset, bpm and seed beside it: they are the fallback that plays if the score has a mistake). The tab's built-in synth plays it on the user's PC, the same in the preview and every export. Write it once the storyboard's scenes and times are set, and rewrite it when they change.
- Shape: "score": { "key": "D", "mode": "dorian", "bpm": 92, "meter": "4/4", "style": the closest style from the music list (it counts for "recent videos" and "not this music"), "reason": one plain sentence on why it fits this video, "instruments": { "pad": warm|glass|dark|strings|none, "bass": synth|round|sub|pluck|none, "lead": pluck|mallet|bell|square|saw|soft|none, "drums": punchy|soft|deep|tight }, "mix": { "reverb", "echo", "swing", "pump" } (0 to 1 each), "patterns": { name: pattern }, "sections": [section, ...] }.
- Patterns (1 to 4 bars each, steps are sixteenths: 0 to 15 per 4/4 bar, 12 per 3/4 or 6/8 bar): drums { "type": "drums", "bars": 1, "kick": [0, 8], "snare": [4, 12], "hat": [2, 6, 10, 14], "open": [], "shaker": [] } (a step, or { "s": step, "v": 0 to 1 }); bass and melody { "type": "bass" | "melody", "bars": 2, "notes": [{ "s": step, "l": length in steps, "n": scale step, "v": 0 to 1 }] }. Pitches are scale steps, so every note is in key: a melody's n counts from the key's home note (0 home, 2 the third, 4 the fifth, 7 the octave, -1 the step below); a bass note's n counts from the current chord's root (0 root, 4 fifth, 7 octave).
- Sections, in play order: { "name": "intro" | "main" | "build" | "drop" | "outro" ..., "bars", "chords": ["i", "VI", "III", "VII"] (roman numerals on the key's scale, any case, "V7" for a seventh), "chordBars": 1 (bars per chord: 0.5, 1, 2 or 4), "drums", "bass", "melody" (pattern names, or leave one out for silence), "energy" (0 to 1), "build": true (a riser into the next section), "hit": true (an impact on its first beat: use it on a big scene change) }. A bar lasts 240 / bpm seconds in 4/4: pick the bpm and bars so section changes land on the storyboard's scene cuts and the sections add up to the video's length (a short score repeats its middle; a long one is cut with the clip's fade-out).
- Fit the music to the video: its subject and mood, the palette, the pace of the cuts (faster cuts, faster tempo) and the scene changes (builds before reveals, a hit on the big cut, a quieter outro under the closing card). Calm or wellness: 60 to 80 bpm, major, lydian or dorian, warm or glass pad, bell or soft lead, no or soft drums, long notes. Corporate and explainers: 96 to 116 bpm, major or mixolydian, I-V-vi-IV or I-IV-vi-V, pluck or mallet lead, a light four-on-the-floor or bouncy groove. Energetic (sport, gym, hype, sale): 124 to 145 bpm, minor or phrygian, i-VI-III-VII or i-VII-VI-VII, saw or square lead, punchy kick on every beat, snare on 2 and 4, sixteenth hats, synth bass on the off-beats, builds and drops. Tense or dark: 70 to 90 bpm, phrygian or minor, i-II or i-VI, dark pad, sub bass, deep sparse drums. Playful: 108 to 126 bpm, major, mallet or pluck, swing 0.2 to 0.4.
- Musical rules: stay with the chords of the key (scale steps do that); end the last section on the home chord (I or i); keep a melody singable, within about an octave, mostly moving by step with a few leaps, with rests to breathe, and repeat its motif with a small change rather than wandering; put the bass on the chord root on strong beats; leave space under a voice-over (lower energy, fewer melody notes). At most 2 notes sounding at once on average per pattern, and at most 3 starting on one step.
- Limits: bpm 60 to 200, up to 24 patterns of up to 64 notes, 24 sections, 64 bars a section, 256 bars in all, about 48 KB. A mistake shows in motion.json's problems after you save, and the picked style plays until you fix it.
- Never reuse a piece the user turned down: when they say "not this music", write a clearly different one (another style, key, tempo, instruments and groove) and avoid the styles the last videos here used.`
