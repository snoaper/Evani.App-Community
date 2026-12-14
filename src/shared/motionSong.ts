// Evani.motion Audio: a song written as code (or as JSON), checked strictly before anything plays
// it. A song is tempo and meter, tracks (each an instrument with notes, a mixer strip and inserts),
// two decks and a crossfader, a master bus with reverb and echo, automation lanes for the DJ moves
// (filter sweeps with resonance, crossfades, key shifts, volume) and timed DJ events (stutter,
// vinyl brake, scratch). shared/motionSongEngine.ts plays the checked song, the same in the preview
// and every export; a live DJ take is saved as a list of timed control changes beside it.
//
// Where it lives: a motion.json audio clip with "song": either the path of a module in the motion
// folder that builds it with the kit's builder (import { Song } from '/kit/song.js'; the stage page
// runs it and hands back its JSON), or the song's JSON written inline. Tone.js-style names (bpm,
// "C#4", "8n", "1:2:0", triggerAttackRelease) so an AI writes it right first time. Ideas only, no
// code, from Tone.js (MIT: names) and Strudel/Tidal (AGPL: the mini-notation's * [] ~ <> idea).
//
// Strict like parseScore: one thing wrong and the whole song is refused with plain-English
// problems (the clip is then left out, or its preset plays). Sizes are capped before anything is
// walked. Pure: no DOM, no Node, no Electron. tests/motionSong.test.mjs.

import { beatsOf, hash32, mixSeed, noteName, noteNumber } from './motionSongMath'
import { SONG_LOOPS, SONG_PACK } from './motionSongPack'

export const SONG_MAX_JSON = 256 * 1024
export const SONG_MAX_TRACKS = 16
export const SONG_MAX_NOTES = 8192 // per track, after steps and patterns are written out
export const SONG_MAX_ALL_NOTES = 24000
export const SONG_MAX_LANES = 48
export const SONG_MAX_POINTS = 512
export const SONG_MAX_EVENTS = 256
export const SONG_MAX_TAKE = 6000
export const SONG_MAX_BARS = 1024
export const SONG_MAX_PATTERN = 512 // characters of one step string or pattern
export const SONG_MIN_BPM = 40
export const SONG_MAX_BPM = 240
export const SONG_BLOCK = 128 // samples per engine block (an AudioWorklet render quantum): live takes land on these
const MAX_NODES = 80000
const MAX_DEPTH = 9
const MAX_MINI_DEPTH = 8
const MAX_POLY = 32

// ---- the checked song ----

export type InstrumentType = 'drums' | 'bass' | 'synth' | 'keys' | 'pluck' | 'sampler' | 'loop'
export const INSTRUMENT_TYPES: readonly InstrumentType[] = ['drums', 'bass', 'synth', 'keys', 'pluck', 'sampler', 'loop']
export const DRUM_KITS = ['808', '909', 'house', 'lofi', 'trap', 'acoustic'] as const
export const BASS_PRESETS = ['acid', 'sub', 'reese', 'pluck', 'fm', 'finger'] as const
export const SYNTH_PRESETS = ['lead-saw', 'lead-square', 'supersaw', 'lead-soft', 'pad-warm', 'pad-glass', 'pad-dark', 'strings', 'brass', 'bell'] as const
export const KEYS_PRESETS = ['epiano', 'organ', 'piano', 'clav'] as const
export const PLUCK_PRESETS = ['guitar', 'harp', 'pizzicato', 'koto', 'nylon'] as const
export const WAVES = ['saw', 'square', 'tri', 'sine', 'supersaw'] as const
export type Wave = (typeof WAVES)[number]

export interface SongZone { key: string; root: number; lo: number; hi: number } // key: a sample's load key
export interface SongInstrument {
  type: InstrumentType
  preset: string // the kit or preset name (sampler: the pack name or "custom"; loop: the loop name or "file")
  wave?: Wave
  voices?: number
  detune?: number // semitones between unison voices
  attack?: number // seconds
  decay?: number
  sustain?: number // 0..1
  release?: number
  cutoff?: number // Hz
  res?: number // 0..1
  env?: number // filter envelope, Hz added at the attack
  glide?: number // beats (bass)
  zones?: SongZone[] // sampler and acoustic drums
  loop?: { key: string; bpm: number; beats: number } // loop: the recording, its own tempo and length
  pitch?: number // loop: semitones (time-stretched to the song's tempo, pitch moved on its own)
}
export type SongFx =
  | { type: 'filter'; mode: 'lp' | 'hp' | 'bp'; cutoff: number; res: number }
  | { type: 'pitch'; semitones: number; mix: number }
  | { type: 'drive'; amount: number }
export interface SongNote {
  t: number // beats from the song's start
  m: number // MIDI note (drums: the General MIDI drum note)
  d: number // beats
  v: number // 0..1
}
export interface SongTrack {
  id: string
  deck: 0 | 1 // A or B
  inst: SongInstrument
  gain: number
  pan: number
  mute: boolean
  send: { reverb: number; delay: number }
  fx: SongFx[]
  duck: { by: string; lane: number | null; depth: number; release: number } | null // release in beats
  notes: SongNote[] // sorted by t, then written order
}
export type LaneCurve = 'linear' | 'exp' | 'step'
export interface SongLane {
  target: string
  points: [number, number][] // [beat, value], sorted
  curve: LaneCurve
}
export type DeckFxType = 'stutter' | 'brake' | 'scratch'
export interface SongEvent {
  type: DeckFxType
  at: number // beats
  beats: number // how long it lasts
  deck: 0 | 1
  slice: number // stutter: the repeated slice, beats; scratch: the arc, beats
  rate: number // scratch: back-and-forth moves per beat
}
export interface SongTakeEvent {
  s: number // sample from the song's start (a multiple of SONG_BLOCK)
  k: string // a control (TAKE_CONTROLS)
  v: number
}
export interface MotionSong {
  title: string
  reason: string
  bpm: number
  beatsPerBar: number
  swing: number // 0..0.5: off-beat sixteenths pushed late
  seed: number
  bars: number
  loop: boolean // the notes repeat every `bars` for as long as the clip plays
  master: { gain: number; reverb: { size: number; damp: number; wet: number }; delay: { beats: number; feedback: number; wet: number; pingpong: boolean; tone: number } }
  decks: [{ gain: number; filter: number; res: number; pitch: number }, { gain: number; filter: number; res: number; pitch: number }]
  xfade: number // 0: deck A only, 1: deck B only
  xfadeCurve: 'power' | 'cut' | 'linear'
  tracks: SongTrack[]
  automation: SongLane[]
  events: SongEvent[]
}

export type SongResult = { ok: true; song: MotionSong } | { ok: false; problems: string[] }

// ---- names ----

export const DRUM_NOTES: Record<string, number> = {
  kick: 36, bd: 36, rim: 37, rs: 37, snare: 38, sd: 38, sn: 38, clap: 39, cp: 39, hat: 42, hh: 42, ch: 42,
  tomlo: 45, lt: 45, openhat: 46, oh: 46, tom: 47, mt: 47, crash: 49, cr: 49, tomhi: 50, ht: 50, ride: 51, rd: 51,
  cowbell: 56, cb: 56, shaker: 70, sh: 70
}
export const DRUM_LANE_NAMES = ['kick', 'snare', 'clap', 'hat', 'openhat', 'rim', 'tomlo', 'tom', 'tomhi', 'crash', 'ride', 'cowbell', 'shaker']
const DRUM_GM = new Set(Object.values(DRUM_NOTES))

// The controls a live take (and the automation lanes) can move, with their ranges.
const DECK_PARAMS: Record<string, [number, number]> = { gain: [0, 2], filter: [-1, 1], res: [0, 1], pitch: [-12, 12] }
const MASTER_PARAMS: Record<string, [number, number]> = { gain: [0, 2], filter: [-1, 1], res: [0, 1], reverb: [0, 1], delay: [0, 1] }
const TRACK_PARAMS: Record<string, [number, number]> = { gain: [0, 4], pan: [-1, 1], cutoff: [20, 20000], reverb: [0, 1], delay: [0, 1] }
// Momentary deck moves in a live take: stutter (v: the slice in beats, 0 stops), brake and scratch (1 on, 0 off).
export const MOMENTARY = ['stutter', 'brake', 'scratch'] as const

// A control's range, or null when it isn't one: "xfade", "deckA.filter", "master.delay", "track:bass.cutoff".
export function controlRange(target: string, trackIds?: ReadonlySet<string>): [number, number] | null {
  if (target === 'xfade') return [0, 1]
  let m = /^deck([AB])\.(\w+)$/.exec(target)
  if (m) return DECK_PARAMS[m[2]] ?? null
  m = /^master\.(\w+)$/.exec(target)
  if (m) return MASTER_PARAMS[m[1]] ?? null
  m = /^track:([A-Za-z][A-Za-z0-9_-]{0,31})\.(\w+)$/.exec(target)
  if (m) {
    if (trackIds && !trackIds.has(m[1])) return null
    return TRACK_PARAMS[m[2]] ?? null
  }
  return null
}
// The take's own controls: every lane control plus the momentary deck moves.
export function takeRange(k: string, trackIds?: ReadonlySet<string>): [number, number] | null {
  const m = /^deck([AB])\.(stutter|brake|scratch)$/.exec(k)
  if (m) return m[2] === 'stutter' ? [0, 4] : [0, 1]
  return controlRange(k, trackIds)
}

// ---- parsing helpers ----

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const short = (x: unknown, n = 40): string => String(typeof x === 'string' ? x : JSON.stringify(x) ?? '').replace(/\s+/g, ' ').slice(0, n)
const TRACK_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
const SRC = /^(?!.*\.\.)(?![/\\])[A-Za-z0-9_\-./ ]{1,200}\.(wav)$/i

function countNodes(x: unknown, depth: number, budget: { n: number }): boolean {
  if (--budget.n < 0 || depth > MAX_DEPTH) return false
  if (Array.isArray(x)) return x.every((v) => countNodes(v, depth + 1, budget))
  if (isObj(x)) return Object.values(x).every((v) => countNodes(v, depth + 1, budget))
  return true
}

class Problems {
  list: string[] = []
  add(s: string): void {
    if (this.list.length < 12) this.list.push(s)
  }
  get any(): boolean {
    return this.list.length > 0
  }
}

// ---- mini-notation (our own small subset of the Tidal idea) ----
// A pattern string is one cycle (a bar unless "cycle" says otherwise), split evenly between its
// steps: "C3 E3 G3 ~" is four quarter notes with a rest. [a b] squeezes a group into one step,
// a*3 plays a step three times in its slot, <a b c> plays a, then b, then c on the next cycles,
// [C3,E3,G3] stacks a chord, ~ is a rest, and a:0.5 sets a step's velocity. Atoms are note names
// ("C#4", "eb3"), MIDI numbers, drum names (bd sd hh oh cp ...) or x (the entry's own note).

type MiniNode =
  | { k: 'atom'; m: number | 'x'; v: number }
  | { k: 'rest' }
  | { k: 'seq'; items: MiniStep[] }
  | { k: 'stack'; layers: MiniNode[] }
  | { k: 'alt'; items: MiniStep[] }
interface MiniStep { node: MiniNode; times: number }

export function parseMini(src: string, drums: boolean): { ok: true; node: MiniNode } | { ok: false; problem: string } {
  const s = String(src ?? '')
  if (s.length > SONG_MAX_PATTERN) return { ok: false, problem: `is ${s.length} characters long; a pattern may be up to ${SONG_MAX_PATTERN}` }
  let i = 0
  const fail = (why: string) => {
    throw new Error(why)
  }
  const ws = () => {
    while (i < s.length && /\s/.test(s[i])) i++
  }
  const atom = (): MiniNode => {
    const m = /^[A-Za-z0-9#_.-]+(?::[0-9.]+)?/.exec(s.slice(i))
    if (!m) fail(`has "${s[i]}" where a note, drum name or rest was expected (at character ${i + 1})`)
    i += m![0].length
    const [name, vel] = m![0].split(':')
    let v = 0.8
    if (vel !== undefined) {
      v = Number(vel)
      if (!(v >= 0 && v <= 1)) fail(`gives "${m![0]}" the velocity ${vel}; it must be from 0 to 1`)
    }
    if (name === '~') return { k: 'rest' }
    if (name === 'x') return { k: 'atom', m: 'x', v }
    const low = name.toLowerCase()
    if (drums && DRUM_NOTES[low] !== undefined) return { k: 'atom', m: DRUM_NOTES[low], v }
    const n = /^\d+$/.test(name) ? noteNumber(Number(name)) : noteNumber(name)
    if (n === null) fail(drums ? `has "${name}", which isn't a drum name (${DRUM_LANE_NAMES.join(', ')}), a note or x` : `has "${name}", which isn't a note (write it like C#4 or Bb2), a MIDI number or x`)
    return { k: 'atom', m: n!, v }
  }
  const step = (depth: number): MiniStep => {
    ws()
    let node: MiniNode
    if (s[i] === '[') {
      i++
      node = layers(depth + 1, ']')
    } else if (s[i] === '<') {
      i++
      const items = seqItems(depth + 1, '>')
      if (!items.length) fail('has an empty <>')
      node = { k: 'alt', items }
    } else if (s[i] === '~') {
      i++
      node = { k: 'rest' }
    } else node = atom()
    let times = 1
    while (s[i] === '*') {
      i++
      const m = /^\d+/.exec(s.slice(i))
      if (!m) fail('has a * without a whole number after it')
      i += m![0].length
      times *= Number(m![0])
      if (!(times >= 1 && times <= 32)) fail('repeats a step more than 32 times (*)')
    }
    return { node, times }
  }
  const seqItems = (depth: number, close: string): MiniStep[] => {
    if (depth > MAX_MINI_DEPTH) fail(`nests brackets more than ${MAX_MINI_DEPTH} deep`)
    const items: MiniStep[] = []
    for (;;) {
      ws()
      if (i >= s.length) {
        if (close) fail(`opens a "${close === ']' ? '[' : '<'}" that is never closed`)
        return items
      }
      if (s[i] === close) {
        i++
        return items
      }
      if (s[i] === ',' || s[i] === ']' || s[i] === '>') {
        if (close === ']' && s[i] === ',') return items
        fail(`has a "${s[i]}" that doesn't belong there (at character ${i + 1})`)
      }
      items.push(step(depth))
      if (items.length > 128) fail('has more than 128 steps in one group')
    }
  }
  const layers = (depth: number, close: string): MiniNode => {
    const ls: MiniNode[] = []
    for (;;) {
      const items = seqItems(depth, close)
      ls.push({ k: 'seq', items })
      if (s[i - 1] === close) break
      if (s[i] === ',') {
        i++
        continue
      }
      break
    }
    if (ls.length > 8) fail('stacks more than 8 layers with ","')
    return ls.length === 1 ? ls[0] : { k: 'stack', layers: ls }
  }
  try {
    const items = seqItems(0, '')
    if (!items.length) return { ok: false, problem: 'is empty' }
    return { ok: true, node: { k: 'seq', items } }
  } catch (e) {
    return { ok: false, problem: e instanceof Error ? e.message : String(e) }
  }
}

// One cycle of a parsed pattern as notes: `start` and `len` in beats, `cycle` counts the cycles
// (for <>), `x` is what an x plays.
export function miniNotes(node: MiniNode, start: number, len: number, cycle: number, x: number, out: SongNote[]): void {
  switch (node.k) {
    case 'rest':
      return
    case 'atom':
      out.push({ t: start, m: node.m === 'x' ? x : node.m, d: len, v: node.v })
      return
    case 'stack':
      for (const l of node.layers) miniNotes(l, start, len, cycle, x, out)
      return
    case 'alt': {
      const it = node.items[cycle % node.items.length]
      const w = len / it.times
      for (let r = 0; r < it.times; r++) miniNotes(it.node, start + r * w, w, cycle, x, out)
      return
    }
    case 'seq': {
      const n = node.items.length
      if (!n) return
      const slot = len / n
      node.items.forEach((it, j) => {
        const w = slot / it.times
        for (let r = 0; r < it.times; r++) miniNotes(it.node, start + j * slot + r * w, w, cycle, x, out)
      })
    }
  }
}

// A step string: one character per step ("x...x...X...x..."): x a hit, X an accent, o a soft hit,
// . or - a rest, _ holds the note before; spaces and | are only for reading.
export function parseSteps(p: string, at: number, stepBeats: number, m: number, out: SongNote[]): string | null {
  const s = String(p ?? '').replace(/[\s|]/g, '')
  if (!s.length) return 'is empty'
  if (s.length > SONG_MAX_PATTERN) return `has ${s.length} steps; up to ${SONG_MAX_PATTERN}`
  let last: SongNote | null = null
  for (let k = 0; k < s.length; k++) {
    const c = s[k]
    if (c === '.' || c === '-') last = null
    else if (c === '_') {
      if (last) last.d += stepBeats
    } else if (c === 'x' || c === 'X' || c === 'o') {
      last = { t: at + k * stepBeats, m, d: stepBeats, v: c === 'X' ? 1 : c === 'o' ? 0.5 : 0.8 }
      out.push(last)
    } else return `has "${c}" at step ${k + 1}; use x (hit), X (accent), o (soft), . (rest) or _ (hold)`
  }
  return null
}

// ---- the parser ----

export interface ParseSongOptions {
  // Sound files in the motion folder a sampler or loop may use ("audio/c4.wav"); unset: any path that looks right.
  files?: ReadonlySet<string>
}

export function parseSong(raw: unknown, o: ParseSongOptions = {}): SongResult {
  const P = new Problems()
  if (!isObj(raw)) return { ok: false, problems: ['The song must be an object (the JSON a Song builds), not a list or a single value.'] }
  let json: string
  try {
    json = JSON.stringify(raw)
  } catch {
    return { ok: false, problems: ['The song could not be read as JSON.'] }
  }
  if (json.length > SONG_MAX_JSON) return { ok: false, problems: [`The song is ${Math.round(json.length / 1024)} KB; it may be up to ${SONG_MAX_JSON / 1024} KB. Use repeats (steps, patterns with times) instead of writing every note.`] }
  if (!countNodes(raw, 0, { n: MAX_NODES })) return { ok: false, problems: ['The song is too big or too deeply nested to read.'] }
  const r = raw

  const num = (x: unknown, what: string, lo: number, hi: number, def: number): number => {
    if (x === undefined || x === null) return def
    if (typeof x !== 'number' || !Number.isFinite(x)) {
      P.add(`${what} must be a number from ${lo} to ${hi} (it is ${short(x)}).`)
      return def
    }
    if (x < lo || x > hi) {
      P.add(`${what} is ${x}; it must be from ${lo} to ${hi}.`)
      return def
    }
    return x
  }
  const bool = (x: unknown, what: string, def: boolean): boolean => {
    if (x === undefined || x === null) return def
    if (typeof x !== 'boolean') P.add(`${what} must be true or false.`)
    return typeof x === 'boolean' ? x : def
  }
  const pick = <T extends string>(x: unknown, what: string, list: readonly T[], def: T): T => {
    if (x === undefined || x === null) return def
    if (typeof x === 'string' && (list as readonly string[]).includes(x)) return x as T
    P.add(`${what} is "${short(x)}"; it must be one of ${list.join(', ')}.`)
    return def
  }
  const text = (x: unknown, n: number): string => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, n) : '')

  const bpm = num(r.bpm, 'The tempo (bpm)', SONG_MIN_BPM, SONG_MAX_BPM, NaN)
  if (r.bpm === undefined) P.add(`The song needs a tempo: "bpm" (${SONG_MIN_BPM} to ${SONG_MAX_BPM}).`)
  const beatsPerBar = Math.round(num(r.beatsPerBar, 'beatsPerBar', 2, 12, 4))
  const time = (x: unknown, what: string, lo = 0, hi = SONG_MAX_BARS * beatsPerBar): number | null => {
    const b = beatsOf(x, beatsPerBar)
    if (b === null) {
      P.add(`${what} is "${short(x)}", which isn't a time: use beats (2.5), "4n", "8n", "1m" or "bars:beats:sixteenths" like "4:0:0".`)
      return null
    }
    if (b < lo || b > hi) {
      P.add(`${what} is ${Math.round(b * 1000) / 1000} beats; it must be from ${lo} to ${hi}.`)
      return null
    }
    return b
  }
  const swing = num(r.swing, 'swing', 0, 0.5, 0)
  const seed = r.seed === undefined ? 0 : Number.isInteger(r.seed) && (r.seed as number) >= 0 && (r.seed as number) <= 4294967295 ? (r.seed as number) : (P.add('seed must be a whole number from 0 to 4294967295.'), 0)
  const bars = Math.round(num(r.bars, 'bars (the song length)', 1, SONG_MAX_BARS, 8))
  const loop = bool(r.loop, 'loop', true)
  const songBeats = bars * beatsPerBar

  // master
  const m = isObj(r.master) ? r.master : {}
  if (r.master !== undefined && !isObj(r.master)) P.add('master must be an object: { gain, reverb, delay }.')
  const rv = isObj(m.reverb) ? m.reverb : {}
  const dl = isObj(m.delay) ? m.delay : {}
  const delayBeats = dl.time === undefined ? 0.75 : time(dl.time, 'The echo time (master.delay.time)', 1 / 32, 8) ?? 0.75
  const master: MotionSong['master'] = {
    gain: num(m.gain, 'master.gain', 0, 2, 1),
    reverb: { size: num(rv.size, 'master.reverb.size', 0, 1, 0.6), damp: num(rv.damp, 'master.reverb.damp', 0, 1, 0.4), wet: num(rv.wet, 'master.reverb.wet', 0, 1, 0.25) },
    delay: { beats: delayBeats, feedback: num(dl.feedback, 'master.delay.feedback', 0, 0.95, 0.35), wet: num(dl.wet, 'master.delay.wet', 0, 1, 0.25), pingpong: bool(dl.pingpong, 'master.delay.pingpong', true), tone: num(dl.tone, 'master.delay.tone', 0, 1, 0.6) }
  }
  const deckOf = (x: unknown, name: string) => {
    const d = isObj(x) ? x : {}
    if (x !== undefined && !isObj(x)) P.add(`decks.${name} must be an object: { gain, filter, res, pitch }.`)
    return { gain: num(d.gain, `decks.${name}.gain`, 0, 2, 1), filter: num(d.filter, `decks.${name}.filter`, -1, 1, 0), res: num(d.res, `decks.${name}.res`, 0, 1, 0.2), pitch: num(d.pitch, `decks.${name}.pitch`, -12, 12, 0) }
  }
  const dk = isObj(r.decks) ? r.decks : {}
  const decks: MotionSong['decks'] = [deckOf(dk.A, 'A'), deckOf(dk.B, 'B')]
  const xfade = num(r.xfade, 'xfade (the crossfader, 0 = deck A, 1 = deck B)', 0, 1, 0)
  const xfadeCurve = pick(r.xfadeCurve, 'xfadeCurve', ['power', 'cut', 'linear'] as const, 'power')

  // tracks
  const tracks: SongTrack[] = []
  if (!Array.isArray(r.tracks) || !r.tracks.length) P.add('The song needs "tracks": a list of at least one track.')
  const rawTracks = Array.isArray(r.tracks) ? r.tracks : []
  if (rawTracks.length > SONG_MAX_TRACKS) P.add(`The song has ${rawTracks.length} tracks; up to ${SONG_MAX_TRACKS}.`)
  const ids = new Set<string>()
  let allNotes = 0
  rawTracks.slice(0, SONG_MAX_TRACKS).forEach((tr, ti) => {
    if (!isObj(tr)) return P.add(`Track ${ti + 1} must be an object with an id and an instrument.`)
    const id = typeof tr.id === 'string' && TRACK_ID.test(tr.id) ? tr.id : ''
    if (!id) return P.add(`Track ${ti + 1} needs an "id": a short name of letters, digits, - or _ that starts with a letter (it is ${short(tr.id)}).`)
    if (ids.has(id)) return P.add(`Two tracks are called "${id}"; each needs its own id.`)
    ids.add(id)
    const T = `Track "${id}"`
    const inst = instrumentOf(tr.instrument, T, P, o, num)
    if (!inst) return
    const drums = inst.type === 'drums' || (inst.type === 'sampler' && inst.preset !== 'custom' && !!SONG_PACK[inst.preset]?.drums)
    const deck = tr.deck === undefined || tr.deck === 'A' ? 0 : tr.deck === 'B' ? 1 : (P.add(`${T}: deck must be "A" or "B".`), 0)
    const send = isObj(tr.send) ? tr.send : {}
    if (tr.send !== undefined && !isObj(tr.send)) P.add(`${T}: send must be an object: { reverb, delay }.`)
    const fx: SongFx[] = []
    if (tr.fx !== undefined && !Array.isArray(tr.fx)) P.add(`${T}: fx must be a list of effects.`)
    for (const [fi, f] of (Array.isArray(tr.fx) ? tr.fx : []).slice(0, 6).entries()) {
      const F = `${T}, effect ${fi + 1}`
      if (!isObj(f)) {
        P.add(`${F} must be an object with a "type".`)
        continue
      }
      if (f.type === 'filter') fx.push({ type: 'filter', mode: pick(f.mode, `${F}: mode`, ['lp', 'hp', 'bp'] as const, 'lp'), cutoff: num(f.cutoff, `${F}: cutoff (Hz)`, 20, 20000, 1200), res: num(f.res, `${F}: res`, 0, 1, 0.3) })
      else if (f.type === 'pitch') fx.push({ type: 'pitch', semitones: num(f.semitones, `${F}: semitones`, -24, 24, 0), mix: num(f.mix, `${F}: mix`, 0, 1, 1) })
      else if (f.type === 'drive') fx.push({ type: 'drive', amount: num(f.amount, `${F}: amount`, 0, 1, 0.4) })
      else P.add(`${F} has the type "${short(f.type)}"; track effects are filter, pitch and drive (echo and reverb are sends: send: { delay, reverb }).`)
    }
    if ((Array.isArray(tr.fx) ? tr.fx.length : 0) > 6) P.add(`${T} has more than 6 effects.`)
    let duck: SongTrack['duck'] = null
    if (tr.duck !== undefined && tr.duck !== null) {
      const d = isObj(tr.duck) ? tr.duck : typeof tr.duck === 'string' ? { by: tr.duck } : null
      if (!d || typeof d.by !== 'string') P.add(`${T}: duck must name the track that pushes it down, like { "by": "drums:kick", "depth": 0.6, "release": "8n" }.`)
      else {
        const [byId, laneName] = d.by.split(':')
        const lane = laneName === undefined ? null : DRUM_NOTES[laneName.toLowerCase()] ?? noteNumber(laneName)
        if (laneName !== undefined && (lane === null || lane === undefined)) P.add(`${T}: duck.by "${d.by}" names "${laneName}", which isn't a drum name or note.`)
        duck = { by: byId, lane: lane ?? null, depth: num(d.depth, `${T}: duck.depth`, 0, 1, 0.6), release: d.release === undefined ? 0.5 : time(d.release, `${T}: duck.release`, 1 / 64, 8) ?? 0.5 }
      }
    }

    // notes
    const notes: SongNote[] = []
    const before = P.list.length
    const fill = (x: number | null, list: SongNote[]) => {
      for (const n of list) notes.push(x === null ? n : n)
    }
    const defNote = drums ? 36 : 60
    const noteVal = (x: unknown, where: string): number[] | null => {
      const one = (y: unknown): number | null => {
        if (typeof y === 'string' && drums && DRUM_NOTES[y.toLowerCase()] !== undefined) return DRUM_NOTES[y.toLowerCase()]
        return noteNumber(y)
      }
      const list = Array.isArray(x) ? x : [x]
      if (!list.length || list.length > 8) {
        P.add(`${where}: a chord has 1 to 8 notes.`)
        return null
      }
      const out: number[] = []
      for (const y of list) {
        const n = one(y)
        if (n === null) {
          P.add(drums ? `${where}: "${short(y)}" isn't a drum name (${DRUM_LANE_NAMES.join(', ')}) or a MIDI note.` : `${where}: "${short(y)}" isn't a note; write it like "C#4", "Bb2" or a MIDI number (60 is middle C).`)
          return null
        }
        out.push(n)
      }
      return out
    }
    if (tr.notes !== undefined && !Array.isArray(tr.notes)) P.add(`${T}: notes must be a list.`)
    const rawNotes = Array.isArray(tr.notes) ? tr.notes : []
    if (rawNotes.length > SONG_MAX_NOTES) P.add(`${T} has ${rawNotes.length} notes; up to ${SONG_MAX_NOTES}.`)
    for (const [ni, n] of rawNotes.slice(0, SONG_MAX_NOTES).entries()) {
      const W = `${T}, note ${ni + 1}`
      const e: Record<string, unknown> | null = Array.isArray(n) ? { t: n[0], n: n[1], d: n[2], v: n[3] } : isObj(n) ? n : null
      if (!e) {
        P.add(`${W} must be { "t": time, "n": note, "d": length, "v": velocity } or [time, note, length, velocity].`)
        break
      }
      const t = time(e.t ?? e.time, `${W}: its time (t)`)
      const d = e.d === undefined && e.duration === undefined ? 0.25 : time(e.d ?? e.duration, `${W}: its length (d)`, 1 / 64, 64)
      const v = num(e.v ?? e.velocity, `${W}: velocity (v)`, 0, 1, 0.8)
      const ms = noteVal(e.n ?? e.note, W)
      if (t === null || d === null || !ms) break
      for (const mm of ms) notes.push({ t, m: mm, d, v })
    }
    // steps: { "kick": "x...x..." } (repeated through the song) or [{ n, p, at, every, times, step }]
    const stepList: Record<string, unknown>[] = []
    if (tr.steps !== undefined) {
      if (Array.isArray(tr.steps)) for (const s of tr.steps) stepList.push(isObj(s) ? s : { p: s })
      else if (isObj(tr.steps)) for (const [k, p] of Object.entries(tr.steps)) stepList.push({ n: k, p })
      else P.add(`${T}: steps must be an object like { "kick": "x...x...x...x..." } or a list.`)
    }
    if (stepList.length > 32) P.add(`${T} has more than 32 step rows.`)
    for (const [si, s] of stepList.slice(0, 32).entries()) {
      const W = `${T}, step row ${si + 1}${typeof s.n === 'string' ? ` ("${s.n}")` : ''}`
      if (typeof s.p !== 'string') {
        P.add(`${W}: the steps must be a string like "x...x...".`)
        continue
      }
      const ms = s.n === undefined ? [defNote] : noteVal(s.n, W)
      const stepBeats = s.step === undefined ? 0.25 : time(s.step, `${W}: step`, 1 / 32, 4)
      const at = s.at === undefined ? 0 : time(s.at, `${W}: at`)
      const len = String(s.p).replace(/[\s|]/g, '').length * (stepBeats ?? 0.25)
      const every = s.every === undefined ? len : time(s.every, `${W}: every`, 1 / 16, songBeats)
      if (!ms || stepBeats === null || at === null || every === null) continue
      const times = s.times === undefined ? Math.max(1, Math.ceil((songBeats - at) / every - 1e-9)) : Math.round(num(s.times, `${W}: times`, 1, 4096, 1))
      for (let k = 0; k < times && notes.length <= SONG_MAX_NOTES; k++)
        for (const mm of ms) {
          const why = parseSteps(s.p, at + k * every, stepBeats, mm, notes)
          if (why) {
            P.add(`${W} ${why}.`)
            k = times
            break
          }
        }
    }
    // patterns (mini-notation): "C3 [E3 G3] <A3 B3> ~" or [{ p, at, cycle, times, n }]
    const miniList: Record<string, unknown>[] = []
    const rawMini = tr.mini ?? tr.pattern
    if (rawMini !== undefined) {
      if (typeof rawMini === 'string') miniList.push({ p: rawMini })
      else if (Array.isArray(rawMini)) for (const s of rawMini) miniList.push(isObj(s) ? s : { p: s })
      else if (isObj(rawMini)) miniList.push(rawMini)
      else P.add(`${T}: mini must be a pattern string or a list of { p, at, cycle, times }.`)
    }
    if (miniList.length > 32) P.add(`${T} has more than 32 patterns.`)
    for (const [pi, s] of miniList.slice(0, 32).entries()) {
      const W = `${T}, pattern ${pi + 1}`
      if (typeof s.p !== 'string') {
        P.add(`${W} must be a string like "C3 [E3 G3] ~ <A3 B3>".`)
        continue
      }
      const parsed = parseMini(s.p, drums)
      if (!parsed.ok) {
        P.add(`${W} ("${short(s.p, 30)}") ${parsed.problem}.`)
        continue
      }
      const cycle = s.cycle === undefined ? beatsPerBar : time(s.cycle, `${W}: cycle`, 1 / 4, 64)
      const at = s.at === undefined ? 0 : time(s.at, `${W}: at`)
      const x = s.n === undefined ? defNote : noteVal(s.n, W)?.[0] ?? null
      if (cycle === null || at === null || x === null) continue
      const times = s.times === undefined ? Math.max(1, Math.ceil((songBeats - at) / cycle - 1e-9)) : Math.round(num(s.times, `${W}: times`, 1, 4096, 1))
      for (let k = 0; k < times && notes.length <= SONG_MAX_NOTES; k++) miniNotes(parsed.node, at + k * cycle, cycle, k, x, notes)
    }
    fill(null, [])
    if (notes.length > SONG_MAX_NOTES) P.add(`${T} has more than ${SONG_MAX_NOTES} notes once its steps and patterns are written out; use fewer repeats.`)
    if (inst.type === 'drums') for (const n of notes) if (!DRUM_GM.has(n.m)) {
      P.add(`${T}: the drum machine plays drum names (${DRUM_LANE_NAMES.join(', ')}), but a note is ${noteName(n.m)}.`)
      break
    }
    const late = notes.find((n) => n.t >= songBeats - 1e-9)
    if (late) P.add(`${T} has a note at bar ${Math.floor(late.t / beatsPerBar) + 1}, after the song's ${bars} bars; make "bars" bigger or move the note.`)
    allNotes += notes.length
    // A stable order: time, then as written (chords keep their order).
    const sorted = notes.map((n, i) => [n, i] as const).sort((a, b) => a[0].t - b[0].t || a[1] - b[1]).map(([n]) => n)
    let poly = 0
    for (let a = 0, b = 0; a < sorted.length; a++) {
      while (b < a && sorted[b].t + sorted[b].d <= sorted[a].t) b++
      poly = Math.max(poly, a - b + 1)
    }
    if (poly > MAX_POLY && inst.type !== 'drums') P.add(`${T} has up to ${poly} notes sounding at once; at most ${MAX_POLY}.`)
    if (P.list.length > before) return
    tracks.push({
      id,
      deck: deck as 0 | 1,
      inst,
      gain: num(tr.gain ?? tr.volume, `${T}: gain`, 0, 4, 1),
      pan: num(tr.pan, `${T}: pan`, -1, 1, 0),
      mute: bool(tr.mute, `${T}: mute`, false),
      send: { reverb: num(send.reverb, `${T}: send.reverb`, 0, 1, 0), delay: num(send.delay, `${T}: send.delay`, 0, 1, 0) },
      fx,
      duck,
      notes: sorted
    })
  })
  if (allNotes > SONG_MAX_ALL_NOTES) P.add(`The song has ${allNotes} notes in all; up to ${SONG_MAX_ALL_NOTES}.`)
  for (const t of tracks) if (t.duck && !ids.has(t.duck.by)) P.add(`Track "${t.id}" is ducked by "${t.duck.by}", but there is no track with that id.`)
  for (const t of tracks) if (t.duck && t.duck.by === t.id) P.add(`Track "${t.id}" can't be ducked by itself.`)

  // automation
  const automation: SongLane[] = []
  if (r.automation !== undefined && !Array.isArray(r.automation)) P.add('automation must be a list of { target, points, curve }.')
  const rawLanes = Array.isArray(r.automation) ? r.automation : []
  if (rawLanes.length > SONG_MAX_LANES) P.add(`The song has ${rawLanes.length} automation lanes; up to ${SONG_MAX_LANES}.`)
  for (const [li, l] of rawLanes.slice(0, SONG_MAX_LANES).entries()) {
    const W = `Automation lane ${li + 1}`
    if (!isObj(l) || typeof l.target !== 'string') {
      P.add(`${W} needs a "target" such as "xfade", "deckA.filter", "master.delay" or "track:bass.cutoff".`)
      continue
    }
    const range = controlRange(l.target, ids)
    if (!range) {
      P.add(`${W} targets "${short(l.target)}", which isn't a control: use xfade, deckA/deckB .gain .filter .res .pitch, master .gain .filter .res .reverb .delay, or track:<id> .gain .pan .cutoff .reverb .delay.`)
      continue
    }
    if (!Array.isArray(l.points) || l.points.length < 1 || l.points.length > SONG_MAX_POINTS) {
      P.add(`${W} ("${l.target}") needs 1 to ${SONG_MAX_POINTS} points: [[time, value], ...].`)
      continue
    }
    const points: [number, number][] = []
    for (const p of l.points) {
      const pt: Record<string, unknown> | null = Array.isArray(p) ? { t: p[0], v: p[1] } : isObj(p) ? p : null
      if (!pt) {
        P.add(`${W} ("${l.target}"): each point is [time, value].`)
        break
      }
      const t = time(pt.t ?? pt.time, `${W} ("${l.target}"): a point's time`)
      const v = num(pt.v ?? pt.value, `${W} ("${l.target}"): a value`, range[0], range[1], NaN)
      if (t === null || !Number.isFinite(v)) break
      points.push([t, v])
    }
    points.sort((a, b) => a[0] - b[0])
    const curve = pick(l.curve, `${W}: curve`, ['linear', 'exp', 'step'] as const, l.target.endsWith('.cutoff') ? 'exp' : 'linear')
    if (points.length === l.points.length) automation.push({ target: l.target, points, curve })
  }

  // DJ events
  const events: SongEvent[] = []
  if (r.events !== undefined && !Array.isArray(r.events)) P.add('events must be a list of DJ moves.')
  const rawEvents = Array.isArray(r.events) ? r.events : []
  if (rawEvents.length > SONG_MAX_EVENTS) P.add(`The song has ${rawEvents.length} DJ events; up to ${SONG_MAX_EVENTS}.`)
  for (const [ei, e] of rawEvents.slice(0, SONG_MAX_EVENTS).entries()) {
    const W = `DJ event ${ei + 1}`
    if (!isObj(e)) {
      P.add(`${W} must be { type, at, beats, deck }.`)
      continue
    }
    const type = pick(e.type, `${W}: type`, ['stutter', 'brake', 'scratch'] as const, 'stutter')
    const at = time(e.at, `${W}: at`)
    const beats = e.beats === undefined ? 1 : time(e.beats, `${W}: beats`, 1 / 16, 64)
    const deck = e.deck === undefined || e.deck === 'A' ? 0 : e.deck === 'B' ? 1 : (P.add(`${W}: deck must be "A" or "B".`), 0)
    const slice = e.slice === undefined ? (type === 'scratch' ? 0.5 : 0.25) : time(e.slice, `${W}: slice`, 1 / 32, 4)
    const rate = num(e.rate, `${W}: rate`, 0.25, 8, 2)
    if (at === null || beats === null || slice === null) continue
    events.push({ type, at, beats, deck: deck as 0 | 1, slice, rate })
  }
  events.sort((a, b) => a.at - b.at)

  if (P.any || !Number.isFinite(bpm)) return { ok: false, problems: P.list.length ? P.list : ['The song can’t be read.'] }
  return {
    ok: true,
    song: { title: text(r.title, 80), reason: text(r.reason, 300), bpm, beatsPerBar, swing, seed, bars, loop, master, decks, xfade, xfadeCurve, tracks, automation, events }
  }
}

function instrumentOf(
  x: unknown,
  T: string,
  P: Problems,
  o: ParseSongOptions,
  num: (x: unknown, what: string, lo: number, hi: number, def: number) => number
): SongInstrument | null {
  const raw = typeof x === 'string' ? { type: x } : isObj(x) ? x : null
  if (!raw) {
    P.add(`${T} needs an "instrument": one of ${INSTRUMENT_TYPES.join(', ')} (a name, or { "type": ..., "preset": ... }).`)
    return null
  }
  // "drums" / "bass" / "synth" ... or a preset name on its own ("acid", "epiano", "pack:piano")
  let type = raw.type as string
  let preset = typeof raw.preset === 'string' ? raw.preset : typeof raw.kit === 'string' ? raw.kit : ''
  const byPreset: [readonly string[], InstrumentType][] = [[DRUM_KITS, 'drums'], [BASS_PRESETS, 'bass'], [SYNTH_PRESETS, 'synth'], [KEYS_PRESETS, 'keys'], [PLUCK_PRESETS, 'pluck']]
  if (typeof type === 'string' && type.startsWith('pack:')) {
    preset = type.slice(5)
    type = SONG_LOOPS[preset] ? 'loop' : 'sampler'
  } else if (typeof type === 'string' && !INSTRUMENT_TYPES.includes(type as InstrumentType)) {
    const hit = byPreset.find(([list]) => list.includes(type))
    if (hit) {
      preset = type
      type = hit[1]
    }
  }
  if (!INSTRUMENT_TYPES.includes(type as InstrumentType)) {
    P.add(`${T}: the instrument "${short(raw.type)}" doesn't exist; use ${INSTRUMENT_TYPES.join(', ')}, a preset name or "pack:<name>".`)
    return null
  }
  const I = `${T}'s instrument`
  const inst: SongInstrument = { type: type as InstrumentType, preset: '' }
  const presetFrom = (list: readonly string[], def: string) => {
    if (!preset) return def
    if (list.includes(preset)) return preset
    P.add(`${I}: the ${type} preset "${short(preset)}" doesn't exist; use ${list.join(', ')}.`)
    return def
  }
  const synthOpts = () => {
    if (raw.wave !== undefined) {
      if (typeof raw.wave === 'string' && (WAVES as readonly string[]).includes(raw.wave)) inst.wave = raw.wave as Wave
      else P.add(`${I}: wave must be one of ${WAVES.join(', ')}.`)
    }
    const opt = (k: keyof SongInstrument, lo: number, hi: number) => {
      if (raw[k] !== undefined) (inst as unknown as Record<string, number>)[k] = num(raw[k], `${I}: ${k}`, lo, hi, lo)
    }
    opt('voices', 1, 8)
    opt('detune', 0, 1)
    opt('attack', 0, 8)
    opt('decay', 0, 8)
    opt('sustain', 0, 1)
    opt('release', 0, 8)
    opt('cutoff', 20, 20000)
    opt('res', 0, 1)
    opt('env', 0, 12000)
    opt('glide', 0, 4)
    if (inst.voices !== undefined) inst.voices = Math.round(inst.voices)
  }
  switch (inst.type) {
    case 'drums':
      inst.preset = presetFrom(DRUM_KITS, '909')
      if (inst.preset === 'acoustic') inst.zones = packZones('acoustic-kit')
      break
    case 'bass':
      inst.preset = presetFrom(BASS_PRESETS, 'acid')
      synthOpts()
      break
    case 'synth':
      inst.preset = presetFrom(SYNTH_PRESETS, 'lead-saw')
      synthOpts()
      break
    case 'keys':
      inst.preset = presetFrom(KEYS_PRESETS, 'epiano')
      synthOpts()
      break
    case 'pluck':
      inst.preset = presetFrom(PLUCK_PRESETS, 'guitar')
      synthOpts()
      break
    case 'sampler': {
      if (raw.release !== undefined) inst.release = num(raw.release, `${I}: release`, 0, 8, 0.3)
      if (raw.attack !== undefined) inst.attack = num(raw.attack, `${I}: attack`, 0, 4, 0)
      if (Array.isArray(raw.zones)) {
        inst.preset = 'custom'
        const zones: SongZone[] = []
        if (!raw.zones.length || raw.zones.length > 64) P.add(`${I}: zones must list 1 to 64 recordings.`)
        for (const [zi, z] of raw.zones.slice(0, 64).entries()) {
          const Z = `${I}, zone ${zi + 1}`
          if (!isObj(z) || typeof z.src !== 'string' || !SRC.test(z.src.replace(/\\/g, '/'))) {
            P.add(`${Z} needs "src": a .wav file in the motion folder (like "audio/piano-c4.wav").`)
            continue
          }
          const src = z.src.replace(/\\/g, '/').replace(/^\.\//, '')
          if (o.files && !o.files.has(src)) P.add(`${Z}: the file "${src}" isn't in the motion folder.`)
          const root = noteNumber(z.note ?? z.root)
          if (root === null) {
            P.add(`${Z} needs "note": the note it was recorded at (like "C4").`)
            continue
          }
          const lo = z.lo === undefined ? null : noteNumber(z.lo)
          const hi = z.hi === undefined ? null : noteNumber(z.hi)
          if ((z.lo !== undefined && lo === null) || (z.hi !== undefined && hi === null)) P.add(`${Z}: lo and hi must be notes like "A3".`)
          zones.push({ key: `src:${src}`, root, lo: lo ?? -1, hi: hi ?? -1 })
        }
        // Unset ranges reach halfway to the next zone.
        zones.sort((a, b) => a.root - b.root)
        zones.forEach((z, i) => {
          if (z.lo < 0) z.lo = i === 0 ? 0 : Math.floor((zones[i - 1].root + z.root) / 2) + 1
          if (z.hi < 0) z.hi = i === zones.length - 1 ? 127 : Math.floor((z.root + zones[i + 1].root) / 2)
        })
        inst.zones = zones
      } else {
        const name = preset || (typeof raw.instrument === 'string' ? raw.instrument.replace(/^pack:/, '') : '')
        if (!SONG_PACK[name]) {
          P.add(`${I}: the sampler needs a pack instrument (${Object.keys(SONG_PACK).join(', ')}) as "preset": "piano", or "zones" of your own recordings.`)
          return null
        }
        inst.preset = name
        inst.zones = packZones(name)
      }
      break
    }
    case 'loop': {
      const name = preset || ''
      if (typeof raw.src === 'string') {
        const src = raw.src.replace(/\\/g, '/').replace(/^\.\//, '')
        if (!SRC.test(src)) {
          P.add(`${I}: the loop's src must be a .wav file in the motion folder.`)
          return null
        }
        if (o.files && !o.files.has(src)) P.add(`${I}: the file "${src}" isn't in the motion folder.`)
        const lb = num(raw.bpm, `${I}: bpm (the loop's own tempo)`, 30, 300, NaN)
        const beats = num(raw.beats, `${I}: beats (the loop's length)`, 1, 64, NaN)
        if (raw.bpm === undefined || raw.beats === undefined) P.add(`${I}: a loop from a file needs its own "bpm" and its length in "beats".`)
        inst.preset = 'file'
        inst.loop = { key: `src:${src}`, bpm: lb, beats }
      } else if (SONG_LOOPS[name]) {
        const L = SONG_LOOPS[name]
        inst.preset = name
        inst.loop = { key: `pack:${L.file}`, bpm: L.bpm, beats: L.beats }
      } else {
        P.add(`${I}: the loop needs "src" (a .wav in the motion folder, with its bpm and beats) or a pack loop as "preset" (${Object.keys(SONG_LOOPS).join(', ')}).`)
        return null
      }
      inst.pitch = num(raw.pitch, `${I}: pitch (semitones)`, -12, 12, 0)
      break
    }
  }
  return inst
}

const packZones = (name: string): SongZone[] => (SONG_PACK[name]?.zones ?? []).map((z) => ({ key: `pack:${z.file}`, root: z.root, lo: z.lo, hi: z.hi }))

// Every recording a song plays (load keys: "pack:piano/n60.wav", "src:audio/break.wav").
export function songSampleKeys(song: MotionSong): string[] {
  const keys = new Set<string>()
  for (const t of song.tracks) {
    for (const z of t.inst.zones ?? []) keys.add(z.key)
    if (t.inst.loop) keys.add(t.inst.loop.key)
  }
  return [...keys].sort()
}

// A live take saved on the clip: [{ s, k, v }], checked against the song's controls.
export function parseTake(raw: unknown, song: MotionSong | null, name: string, problems: string[]): SongTakeEvent[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) {
    problems.push(`${name}: the live take must be a list of { s, k, v }, so it was ignored.`)
    return undefined
  }
  if (raw.length > SONG_MAX_TAKE) problems.push(`${name}: the live take has ${raw.length} moves; only the first ${SONG_MAX_TAKE} play.`)
  const ids = song ? new Set(song.tracks.map((t) => t.id)) : undefined
  const out: SongTakeEvent[] = []
  let bad = 0
  for (const e of raw.slice(0, SONG_MAX_TAKE)) {
    const ok = isObj(e) && Number.isInteger(e.s) && (e.s as number) >= 0 && (e.s as number) % SONG_BLOCK === 0 && typeof e.k === 'string' && typeof e.v === 'number' && Number.isFinite(e.v)
    const range = ok ? takeRange(e.k as string, ids) : null
    if (!ok || !range || (e.v as number) < range[0] || (e.v as number) > range[1]) {
      bad++
      continue
    }
    out.push({ s: e.s as number, k: e.k as string, v: e.v as number })
  }
  if (bad) problems.push(`${name}: ${bad} move${bad === 1 ? '' : 's'} in the live take can't be played, so ${bad === 1 ? 'it was' : 'they were'} left out.`)
  // A stable order: by sample, then as recorded.
  return out.map((e, i) => [e, i] as const).sort((a, b) => a[0].s - b[0].s || a[1] - b[1]).map(([e]) => e)
}

// A song's identity for caches: the same checked song (and take) gives the same key.
export function songKey(song: MotionSong, take?: readonly SongTakeEvent[]): string {
  const j = JSON.stringify([song, take ?? []])
  const a = hash32(j)
  const b = mixSeed(a, hash32(j.slice(j.length >> 1)) ^ j.length)
  return (a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')).slice(0, 16)
}

// Seconds per beat and the song's written length.
export const songBeatSeconds = (s: Pick<MotionSong, 'bpm'>): number => 60 / s.bpm
export const songSeconds = (s: Pick<MotionSong, 'bpm' | 'bars' | 'beatsPerBar'>): number => (s.bars * s.beatsPerBar * 60) / s.bpm

// One line for the music box: "124 bpm, 16 bars: drums (909), bass (acid), keys (epiano), lead (lead-saw)".
export function songSummary(s: MotionSong): string {
  return `${Math.round(s.bpm)} bpm, ${s.bars} bars: ${s.tracks.map((t) => `${t.id} (${t.inst.type === 'sampler' || t.inst.type === 'loop' ? `${t.inst.type} ${t.inst.preset}` : t.inst.preset})`).join(', ')}`
}

// ---- the Motion AI's guide (one constant string, part of its system prompt) ----

export const MOTION_SONG_GUIDE = `Evani.motion Audio (songs as code): when the user asks for a song, a beat, a DJ mix or music you build track by track, write it with the kit's song builder instead of a score. A song is tempo, tracks (instruments with notes), two decks with a crossfader, a master bus with reverb and echo, automation lanes and DJ moves; the tab's own engine plays it, the same in the preview and every export, and the user can perform on it live with the DJ decks in the Music editor (their take is saved on the clip as "take" and plays back exactly).
- Write it as a module in the motion folder (song.js) and point a music clip at it: { "id": "music", "kind": "music", "song": "song.js", "gain": 0.9 } (you may keep a preset on the clip as the fallback). The builder's typed API is in the read-only copy named in <motion> (song.d.ts); read it once before writing a song. Shape:
  import { Song } from '/kit/song.js'
  const song = new Song({ bpm: 124, bars: 16, swing: 0.1, seed: 7, title: '...', reason: 'why it fits' })
  const drums = song.track('drums', 'drums', { kit: '909' })     // instruments: drums (808 909 house lofi trap acoustic), bass (acid sub reese pluck fm finger), synth (lead-saw lead-square supersaw lead-soft pad-warm pad-glass pad-dark strings brass bell), keys (epiano organ piano clav), pluck (guitar harp pizzicato koto nylon), sampler (pack: piano harp marimba glockenspiel acoustic-kit, or your own zones), loop (pack: break-100, or a .wav with its bpm: time-stretched to the song's tempo, "pitch" moves its key on its own)
  drums.steps('kick', 'x...x...x...x...'); drums.steps('hat', '..x...x...x...x.'); drums.mini('~ sd ~ sd')
  const bass = song.track('bass', 'acid', { deck: 'A', duck: { by: 'drums:kick', depth: 0.6 } })
  bass.mini('A1*2 [~ A1] C2 <G1 E1>')                           // one bar per cycle: [] groups, *n repeats, <> alternates per bar, ~ rests, [C3,E3,G3] chords, a:0.5 velocity
  bass.triggerAttackRelease('A1', '8n', '4:0:2', 0.9)          // note, length, time ("bars:beats:sixteenths", "4n", or beats), velocity
  song.track('keys', 'epiano', { send: { reverb: 0.3 } }).chords(['Am7', 'Fmaj7', 'C', 'G'], { every: '1m', octave: 3 })
  const lead = song.track('lead', 'lead-saw', { deck: 'B', send: { delay: 0.3 } })
  song.crossfade('8:0:0', '12:0:0', 'B')                        // equal-power crossfade from deck A to B; curve 'cut' for a hard DJ cut
  song.filterSweep('deckA', '6:0:0', '8:0:0', { to: 0.8, res: 0.7 })   // DJ filter: -1 low-pass closed .. 0 open .. 1 high-pass
  song.stutter('15:2:0', { beats: 2, slice: '16n' }); song.brake('15:3:0', { beats: 1 }); song.scratch('7:3:0', { beats: 1 })
  song.keyShift('deckB', '12:0:0', 2); song.automate('track:lead.cutoff', [['8:0:0', 400], ['12:0:0', 6000]], 'exp')
  song.master({ reverb: { size: 0.7, wet: 0.25 }, delay: { time: '8n.', feedback: 0.4, wet: 0.2 } })
  export default song
- Times are beats from the song's start (numbers), Tone.js strings ("4n", "8n", "16n", "1m", "8t", "4n."), or "bars:beats:sixteenths" ("4:2:0" is bar 5, beat 3). A beat lasts 60 / bpm seconds and a 4/4 bar 240 / bpm, so place builds, drops and crossfades on the storyboard's cuts. "loop": true (the default) repeats the notes every "bars" for as long as the clip plays; automation and DJ moves stay where you put them.
- Mix: track gain (0 to 4), pan (-1 to 1), sends to the master reverb and echo (0 to 1), inserts fx: [{ type: 'filter', mode: 'lp' | 'hp' | 'bp', cutoff, res }, { type: 'pitch', semitones }, { type: 'drive', amount }], and duck: { by: 'drums:kick', depth, release } for sidechain pumping. Keep 6 tracks or fewer unless asked, every part in one key, the bass under the kick, the lead out of the vocal range when there's a voice-over.
- Limits: 40 to 240 bpm, 16 tracks, 8192 notes a track, 48 automation lanes, 256 DJ events, 1024 bars. A mistake shows in motion.json's problems after you save (in plain words, naming the track and note), and the song is left out until you fix it.`
