// Evani.motion Audio's song builder, served to motion pages as /kit/song.js (types: song.d.ts).
// A scene's song module builds a Song with Tone.js-style names and exports it:
//   import { Song } from '/kit/song.js'
//   const song = new Song({ bpm: 124, bars: 16 })
//   song.track('drums', 'drums', { kit: '909' }).steps('kick', 'x...x...x...x...')
//   export default song
// The builder only writes the song down as plain JSON (song.toJSON()); Evani.App checks it strictly
// (src/shared/motionSong.ts parseSong, plain-English problems) and plays it with its own engine,
// the same in the preview, the live decks and every export. Times are beats (numbers), Tone.js
// strings ("4n", "8n.", "1m", "8t") or "bars:beats:sixteenths" ("4:2:0"); notes are names ("C#4",
// "Bb2"), MIDI numbers or drum names (kick, snare, clap, hat, openhat ...). Plain browser
// JavaScript, no imports, no DOM: it runs in the page and in Node alike. Ideas only (no code)
// from Tone.js (MIT): its names, so an AI writes this right first time.

const CHORDS = {
  '': [0, 4, 7], maj: [0, 4, 7], M: [0, 4, 7], m: [0, 3, 7], min: [0, 3, 7], '5': [0, 7], dim: [0, 3, 6], aug: [0, 4, 8],
  sus2: [0, 2, 7], sus4: [0, 5, 7], sus: [0, 5, 7], '6': [0, 4, 7, 9], m6: [0, 3, 7, 9], '7': [0, 4, 7, 10], maj7: [0, 4, 7, 11],
  M7: [0, 4, 7, 11], m7: [0, 3, 7, 10], min7: [0, 3, 7, 10], dim7: [0, 3, 6, 9], m7b5: [0, 3, 6, 10], add9: [0, 4, 7, 14],
  madd9: [0, 3, 7, 14], '9': [0, 4, 7, 10, 14], maj9: [0, 4, 7, 11, 14], m9: [0, 3, 7, 10, 14], '7sus4': [0, 5, 7, 10]
}
const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

// "Am7" / "F#maj7" / "Bb" / "Gsus4" -> MIDI notes, the root in `octave` (C4 = 60).
export function chordNotes(name, octave = 4) {
  const m = /^([A-G])(#|b)?(.*)$/.exec(String(name).trim())
  if (!m || !(m[3] in CHORDS)) throw new Error(`"${name}" isn't a chord this builder knows (like C, Am, F#m7, Bbmaj7, Gsus4, Cadd9, E7)`)
  const root = PC[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + 12 * (octave + 1)
  return CHORDS[m[3]].map((i) => root + i)
}

function seeded(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const STEP = { '16n': 0.25, '8n': 0.5, '4n': 1, '32n': 0.125, '2n': 2 }
const beatsIn = (x, bpb) => {
  if (typeof x === 'number') return x
  const s = String(x)
  let m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)(?::(\d+(?:\.\d+)?))?$/.exec(s)
  if (m) return Number(m[1]) * bpb + Number(m[2]) + (m[3] ? Number(m[3]) / 4 : 0)
  m = /^(\d+)(n|m)(t|\.)?$/.exec(s)
  if (m) {
    let b = m[2] === 'm' ? Number(m[1]) * bpb : 4 / Number(m[1])
    if (m[3] === 't') b *= 2 / 3
    else if (m[3] === '.') b *= 1.5
    return b
  }
  if (s in STEP) return STEP[s]
  return Number(s)
}

export class Track {
  constructor(song, spec) {
    this.song = song
    this.spec = spec
  }
  get id() {
    return this.spec.id
  }
  // Tone.js: synth.triggerAttackRelease(note or [notes], duration, time, velocity)
  triggerAttackRelease(note, duration = '8n', time = 0, velocity = 0.8) {
    this.spec.notes.push([time, note, duration, velocity])
    return this
  }
  note(time, note, duration = '8n', velocity = 0.8) {
    return this.triggerAttackRelease(note, duration, time, velocity)
  }
  // Plays a loop or one-shot (a loop instrument) from `time` for `length`.
  play(time = 0, length = '1m', velocity = 0.9) {
    return this.triggerAttackRelease(60, length, time, velocity)
  }
  // A step string per note or drum: "x...x...X...o..." (x hit, X accent, o soft, . rest, _ hold).
  // Repeats through the song unless { times } or { every } say otherwise.
  steps(note, pattern, opts = {}) {
    if (pattern === undefined) [note, pattern] = [undefined, note]
    this.spec.steps.push({ ...(note === undefined ? {} : { n: note }), p: pattern, ...opts })
    return this
  }
  // A mini-notation pattern, one cycle a bar: "C3 [E3 G3] <A3 B3> ~", "bd*4, ~ sd" (see song.d.ts).
  mini(pattern, opts = {}) {
    this.spec.mini.push({ p: pattern, ...opts })
    return this
  }
  // Chords by name, one every `every` (a bar), held for `duration` (default: until the next one).
  chords(names, opts = {}) {
    const bpb = this.song.spec.beatsPerBar
    const every = beatsIn(opts.every ?? '1m', bpb)
    const at = beatsIn(opts.at ?? 0, bpb)
    const times = opts.times ?? Math.max(1, Math.ceil((this.song.spec.bars * bpb - at) / every / names.length))
    const dur = opts.duration ?? every
    for (let r = 0; r < times; r++)
      names.forEach((name, i) => {
        const t = at + (r * names.length + i) * every
        if (t >= this.song.spec.bars * bpb) return
        this.spec.notes.push([t, chordNotes(name, opts.octave ?? 4), dur, opts.velocity ?? 0.7])
      })
    return this
  }
  // Each chord broken into notes: 'up', 'down', 'updown', one every `rate`.
  arp(names, opts = {}) {
    const bpb = this.song.spec.beatsPerBar
    const every = beatsIn(opts.every ?? '1m', bpb)
    const rate = beatsIn(opts.rate ?? '16n', bpb)
    const at = beatsIn(opts.at ?? 0, bpb)
    const order = opts.pattern ?? 'up'
    const times = opts.times ?? Math.max(1, Math.ceil((this.song.spec.bars * bpb - at) / every / names.length))
    for (let r = 0; r < times; r++)
      names.forEach((name, i) => {
        let ns = chordNotes(name, opts.octave ?? 4)
        if (order === 'down') ns = ns.slice().reverse()
        else if (order === 'updown') ns = ns.concat(ns.slice(1, -1).reverse())
        const t0 = at + (r * names.length + i) * every
        for (let k = 0; k * rate < every - 1e-9; k++) {
          const t = t0 + k * rate
          if (t >= this.song.spec.bars * bpb) break
          this.spec.notes.push([t, ns[k % ns.length], rate * (opts.gate ?? 0.9), opts.velocity ?? 0.7])
        }
      })
    return this
  }
  // Mixer and inserts: { gain, pan, mute, deck, send: { reverb, delay }, duck: { by, depth, release } }.
  set(o) {
    Object.assign(this.spec, o)
    return this
  }
  // Inserts: { type: 'filter', mode, cutoff, res } | { type: 'pitch', semitones } | { type: 'drive', amount }.
  fx(effect) {
    ;(this.spec.fx ??= []).push(effect)
    return this
  }
}

export class Song {
  constructor(opts = {}) {
    const { bpm = 120, beatsPerBar = 4, swing = 0, seed = 1, bars = 8, loop = true, title = '', reason = '' } = opts
    this.spec = { bpm, beatsPerBar, swing, seed, bars, loop, title, reason, tracks: [], automation: [], events: [], master: {}, decks: {}, xfade: 0, xfadeCurve: 'power' }
    const song = this
    this._random = seeded(seed)
    // Tone.js: Transport.bpm.value, Transport.swing, Transport.timeSignature
    this.Transport = {
      bpm: {
        get value() {
          return song.spec.bpm
        },
        set value(v) {
          song.spec.bpm = v
        }
      },
      get swing() {
        return song.spec.swing
      },
      set swing(v) {
        song.spec.swing = v
      },
      get timeSignature() {
        return song.spec.beatsPerBar
      },
      set timeSignature(v) {
        song.spec.beatsPerBar = Array.isArray(v) ? v[0] : v
      }
    }
  }
  // A seeded random number in [0, 1): the same every time the song is built.
  random() {
    return this._random()
  }
  // A track: track(id, instrument, options). instrument: 'drums', 'bass', 'synth', 'keys', 'pluck',
  // 'sampler', 'loop', a preset name ('acid', 'epiano', 'pad-warm' ...) or 'pack:piano'.
  track(id, instrument, opts = {}) {
    const { kit, preset, wave, voices, detune, attack, decay, sustain, release, cutoff, res, env, glide, zones, src, bpm, beats, pitch, ...mix } = opts
    const inst = { type: instrument }
    for (const [k, v] of Object.entries({ kit, preset, wave, voices, detune, attack, decay, sustain, release, cutoff, res, env, glide, zones, src, bpm, beats, pitch })) if (v !== undefined) inst[k] = v
    const spec = { id, instrument: inst, notes: [], steps: [], mini: [], ...mix }
    this.spec.tracks.push(spec)
    return new Track(this, spec)
  }
  // Tone.js-like Loop: calls back(time, index) every `interval` from `from` until `to` (beats or strings).
  loop(back, interval = '1m', { from = 0, to } = {}) {
    const bpb = this.spec.beatsPerBar
    const step = beatsIn(interval, bpb)
    const end = to === undefined ? this.spec.bars * bpb : beatsIn(to, bpb)
    for (let t = beatsIn(from, bpb), i = 0; t < end - 1e-9 && i < 4096; t += step, i++) back(t, i)
    return this
  }
  // Tone.js-like Pattern: calls back(time, value) stepping through `values` ('up', 'down', 'upDown', 'random').
  pattern(back, values, order = 'up', interval = '8n', range = {}) {
    const seq = order === 'down' ? values.slice().reverse() : order === 'upDown' ? values.concat(values.slice(1, -1).reverse()) : values
    return this.loop((t, i) => back(t, order === 'random' ? values[Math.floor(this.random() * values.length)] : seq[i % seq.length]), interval, range)
  }
  automate(target, points, curve) {
    this.spec.automation.push({ target, points, ...(curve ? { curve } : {}) })
    return this
  }
  // An equal-power crossfade to deck `to` ('A' or 'B') between two times; { curve: 'cut' } for a DJ cut.
  crossfade(from, to, deck = 'B', opts = {}) {
    if (opts.curve) this.spec.xfadeCurve = opts.curve
    return this.automate('xfade', [[from, deck === 'B' ? 0 : 1], [to, deck === 'B' ? 1 : 0]])
  }
  // A DJ filter sweep on 'deckA', 'deckB' or 'master': the knob moves from `opts.from` (0, open) to
  // `opts.to` (-1 low-pass closed .. 1 high-pass), with resonance `opts.res`.
  filterSweep(where, from, to, opts = {}) {
    const res = opts.res ?? 0.6
    this.automate(`${where}.res`, [[from, res]], 'step')
    return this.automate(`${where}.filter`, [[from, opts.from ?? 0], [to, opts.to ?? -0.8]])
  }
  // Key shift (semitones, tempo kept) on a deck from a time on.
  keyShift(where, at, semitones) {
    return this.automate(`${where}.pitch`, [[at, semitones]], 'step')
  }
  stutter(at, { beats = 1, slice = '16n', deck = 'A' } = {}) {
    this.spec.events.push({ type: 'stutter', at, beats, slice, deck })
    return this
  }
  brake(at, { beats = 1, deck = 'A' } = {}) {
    this.spec.events.push({ type: 'brake', at, beats, deck })
    return this
  }
  scratch(at, { beats = 1, deck = 'A', slice = '8n', rate = 2 } = {}) {
    this.spec.events.push({ type: 'scratch', at, beats, deck, slice, rate })
    return this
  }
  master(o) {
    Object.assign(this.spec.master, o)
    return this
  }
  deck(name, o) {
    this.spec.decks[name] = { ...(this.spec.decks[name] ?? {}), ...o }
    return this
  }
  toJSON() {
    const tracks = this.spec.tracks.map((t) => {
      const out = { ...t }
      for (const k of ['notes', 'steps', 'mini']) if (!out[k].length) delete out[k]
      return out
    })
    return JSON.parse(JSON.stringify({ ...this.spec, tracks }))
  }
}

export default Song
