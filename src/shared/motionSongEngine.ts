// Evani.motion Audio's engine: plays a checked song (shared/motionSong.ts) block by block, 128
// samples at a time, the same code for the export (offline, in the mix worker) and the live DJ
// decks (renderer/src/motion/songLive.ts runs it in a worker and streams it ahead of the audio
// clock). Same song, same take, same samples, on every PC: fixed block size and order, seeded
// noise, no implementation-defined maths (shared/motionSongMath.ts).
//
// Per block: scheduled control changes land (the written DJ events, then a saved live take), live
// changes land (the decks), automation lanes move every control nobody has touched live, notes
// start (sample-accurate inside the block: sample = round(beat * 60 * sr / bpm)), each track's
// voices render, then its inserts (filter, key shift, drive), sidechain ducking, gain and pan, into
// its deck; each deck runs its DJ filter, key shift and moves (stutter, brake, scratch), then the
// crossfader; the master adds the echo and reverb returns, its own DJ filter and gain, and a soft
// saturator keeps it in range. A take is a list of { s, k, v }: sample s (a block start), control
// k, value v; replaying it here reproduces the live performance exactly.
// Pure: no DOM, no Node. tests/motionSong.test.mjs.

import { exp2, hash32, log2, mixSeed, semis, softClip } from './motionSongMath'
import { DeckFx, DjFilter, Echo, PitchShifter, Reverb, Svf, panGains, xfadeGains, resQ } from './motionSongDsp'
import { chokeOpenHats, MONO, voiceFor, type Voice, type VoiceCtx } from './motionSongVoices'
import { SONG_BLOCK, songSeconds, type MotionSong, type SongLane, type SongTakeEvent, type SongTrack } from './motionSong'

const B = SONG_BLOCK
const MAX_VOICES = 24
const TAIL_SECONDS = 4 // a song that doesn't loop renders this long past its last bar (reverb, echo)

interface Ctl {
  s: number
  k: string
  v: number
  r?: number // scratch rate
  live?: boolean // a take move: it takes the control away from automation
}

interface TrackState {
  t: SongTrack
  idx: number
  seed: number
  voices: Voice[]
  // the next note: loop k, note j
  k: number
  j: number
  gain: number
  gainTo: number
  pan: number
  panTo: number
  sendR: number
  sendD: number
  filter: Svf[] | null // [L, R] for a "filter" insert (or the one cutoff automation adds)
  filterMode: 'lp' | 'hp' | 'bp'
  cutoff: number
  res: number
  shifters: PitchShifter[] | null
  shiftRatio: number
  shiftMix: number
  drive: number
  lastTrig: number // the last note-on that ducks others (sample), -1 none
  trigs: number[] // this block's note-ons (samples), in order: the ducking keys
  trigLanes: number[] // each one's note (for "drums:kick")
  L: Float32Array
  R: Float32Array
}

interface DeckState {
  gain: number
  gainTo: number
  filter: DjFilter
  pitch: number
  shift: [PitchShifter, PitchShifter]
  shiftOn: number // 0..1 crossfade into the shifted signal
  fx: DeckFx
  L: Float32Array
  R: Float32Array
  rvL: Float32Array
  rvR: Float32Array
  dlL: Float32Array
  dlR: Float32Array
}

export interface SongEngineOptions {
  sampleRate: number
  // Recordings at the engine's rate, mono, by load key (songSampleKeys); missing ones are silent.
  samples?: Map<string, Float32Array>
  take?: readonly SongTakeEvent[]
  // How long the song plays, in samples (the clip's length); the notes stop scheduling there.
  length: number
}

// The control values the live decks show.
export interface SongDeckView {
  xfade: number
  decks: { gain: number; filter: number; res: number; pitch: number; mode: string }[]
  master: { gain: number; filter: number; reverb: number; delay: number }
}

export class SongEngine {
  readonly sr: number
  readonly spb: number // samples per beat
  readonly length: number
  pos = 0 // the next block's first sample
  private song: MotionSong
  private ctx: VoiceCtx
  private tracks: TrackState[]
  private byId: Map<string, TrackState>
  private decks: [DeckState, DeckState]
  private xfade: number
  private xfadeTo: number
  private master: { gain: number; gainTo: number; filter: DjFilter; reverb: number; delay: number }
  private echo: Echo
  private verb: Reverb
  private lanes: { lane: SongLane; logs: number[] | null }[]
  private sched: Ctl[]
  private next = 0
  private pending: Ctl[] = []
  private overridden = new Set<string>()
  private loopBeats: number
  private mL = new Float32Array(B)
  private mR = new Float32Array(B)
  private rvL = new Float32Array(B)
  private rvR = new Float32Array(B)
  private dlL = new Float32Array(B)
  private dlR = new Float32Array(B)
  private recorded: SongTakeEvent[] = []

  constructor(song: MotionSong, o: SongEngineOptions) {
    this.song = song
    this.sr = Math.round(o.sampleRate)
    this.spb = (60 * this.sr) / song.bpm
    this.length = Math.max(B, Math.round(o.length))
    this.loopBeats = song.bars * song.beatsPerBar
    this.ctx = { sr: this.sr, spb: this.spb, bpm: song.bpm, samples: o.samples ?? new Map() }
    const cutoffLanes = new Set(song.automation.filter((l) => l.target.endsWith('.cutoff')).map((l) => l.target.slice(6, -7)))
    this.tracks = song.tracks.map((t, idx) => {
      const fx = t.fx.find((f) => f.type === 'filter')
      const pitch = t.fx.find((f) => f.type === 'pitch')
      const drive = t.fx.find((f) => f.type === 'drive')
      const wantFilter = !!fx || cutoffLanes.has(t.id)
      const st: TrackState = {
        t,
        idx,
        seed: mixSeed(song.seed, hash32(t.id)),
        voices: [],
        k: 0,
        j: 0,
        gain: t.gain,
        gainTo: t.gain,
        pan: t.pan,
        panTo: t.pan,
        sendR: t.send.reverb,
        sendD: t.send.delay,
        filter: wantFilter ? [new Svf(), new Svf()] : null,
        filterMode: fx && fx.type === 'filter' ? fx.mode : 'lp',
        cutoff: fx && fx.type === 'filter' ? fx.cutoff : 20000,
        res: fx && fx.type === 'filter' ? fx.res : 0.1,
        shifters: pitch ? [new PitchShifter(this.sr), new PitchShifter(this.sr)] : null,
        shiftRatio: pitch && pitch.type === 'pitch' ? semis(pitch.semitones) : 1,
        shiftMix: pitch && pitch.type === 'pitch' ? pitch.mix : 0,
        drive: drive && drive.type === 'drive' ? drive.amount : 0,
        lastTrig: -1,
        trigs: [],
        trigLanes: [],
        L: new Float32Array(B),
        R: new Float32Array(B)
      }
      this.setTrackFilter(st)
      return st
    })
    this.byId = new Map(this.tracks.map((t) => [t.t.id, t]))
    const deck = (d: MotionSong['decks'][number]): DeckState => {
      const filter = new DjFilter(this.sr)
      filter.set(d.filter, d.res)
      return {
        gain: d.gain,
        gainTo: d.gain,
        filter,
        pitch: d.pitch,
        shift: [new PitchShifter(this.sr), new PitchShifter(this.sr)],
        shiftOn: d.pitch !== 0 ? 1 : 0,
        fx: new DeckFx(this.sr, this.spb),
        L: new Float32Array(B),
        R: new Float32Array(B),
        rvL: new Float32Array(B),
        rvR: new Float32Array(B),
        dlL: new Float32Array(B),
        dlR: new Float32Array(B)
      }
    }
    this.decks = [deck(song.decks[0]), deck(song.decks[1])]
    this.xfade = this.xfadeTo = song.xfade
    const mf = new DjFilter(this.sr)
    this.master = { gain: song.master.gain, gainTo: song.master.gain, filter: mf, reverb: song.master.reverb.wet, delay: song.master.delay.wet }
    const md = song.master.delay
    this.echo = new Echo(this.sr, md.beats * this.spb, md.feedback, md.tone, md.pingpong)
    this.verb = new Reverb(this.sr, song.master.reverb.size, song.master.reverb.damp, song.seed)
    this.lanes = song.automation.map((lane) => ({ lane, logs: lane.curve === 'exp' && lane.points.every(([, v]) => v > 0) ? lane.points.map(([, v]) => log2(v)) : null }))
    // Written DJ events, then the saved take (at the same sample the event goes first).
    const q = (beats: number): number => Math.floor(Math.round(beats * this.spb) / B) * B
    const written: Ctl[] = []
    for (const e of song.events) {
      const deckName = e.deck === 0 ? 'A' : 'B'
      const k = `deck${deckName}.${e.type}`
      const on = e.type === 'stutter' ? e.slice : e.type === 'brake' ? e.beats : e.slice
      written.push({ s: q(e.at), k, v: on, r: e.rate })
      written.push({ s: q(e.at + e.beats), k, v: 0 })
    }
    const take: Ctl[] = (o.take ?? []).map((e) => ({ s: e.s, k: e.k, v: e.v, live: true }))
    this.sched = [...written.map((c, i) => [c, i, 0] as const), ...take.map((c, i) => [c, i, 1] as const)]
      .sort((a, b) => a[0].s - b[0].s || a[2] - b[2] || a[1] - b[1])
      .map(([c]) => c)
  }

  // ---- controls ----

  // A live move: it lands at the start of the next block and is recorded there.
  control(k: string, v: number): void {
    this.pending.push({ s: -1, k, v, live: true })
  }
  // The live moves recorded so far, as a take ({ s, k, v }).
  take(): SongTakeEvent[] {
    return this.recorded.slice()
  }

  view(): SongDeckView {
    return {
      xfade: this.xfadeTo,
      decks: this.decks.map((d) => ({ gain: d.gainTo, filter: d.filter.value, res: d.filter.resonance, pitch: d.pitch, mode: d.fx.current })),
      master: { gain: this.master.gainTo, filter: this.master.filter.value, reverb: this.master.reverb, delay: this.master.delay }
    }
  }

  private setTrackFilter(st: TrackState): void {
    if (!st.filter) return
    const q = resQ(st.res)
    st.filter[0].set(st.cutoff, q, this.sr)
    st.filter[1].set(st.cutoff, q, this.sr)
  }

  private apply(c: Ctl): void {
    if (c.live) this.overridden.add(c.k)
    const v = c.v
    if (c.k === 'xfade') {
      this.xfadeTo = v
      return
    }
    let m = /^deck([AB])\.(\w+)$/.exec(c.k)
    if (m) {
      const d = this.decks[m[1] === 'A' ? 0 : 1]
      switch (m[2]) {
        case 'gain':
          d.gainTo = v
          break
        case 'filter':
          d.filter.set(v, d.filter.resonance)
          break
        case 'res':
          d.filter.set(d.filter.value, v)
          break
        case 'pitch':
          d.pitch = v
          break
        case 'stutter':
          if (v > 0) d.fx.set('stutter', v * this.spb)
          else if (d.fx.current === 'stutter') d.fx.set('play')
          break
        case 'brake':
          if (v > 0) d.fx.set('brake', v * this.spb)
          else if (d.fx.current === 'brake') d.fx.set('play')
          break
        case 'scratch':
          if (v > 0) d.fx.set('scratch', v * this.spb, c.r ?? 2)
          else if (d.fx.current === 'scratch') d.fx.set('play')
          break
      }
      return
    }
    m = /^master\.(\w+)$/.exec(c.k)
    if (m) {
      const M = this.master
      if (m[1] === 'gain') M.gainTo = v
      else if (m[1] === 'filter') M.filter.set(v, M.filter.resonance)
      else if (m[1] === 'res') M.filter.set(M.filter.value, v)
      else if (m[1] === 'reverb') M.reverb = v
      else if (m[1] === 'delay') M.delay = v
      return
    }
    m = /^track:([^.]+)\.(\w+)$/.exec(c.k)
    if (m) {
      const st = this.byId.get(m[1])
      if (!st) return
      if (m[2] === 'gain') st.gainTo = v
      else if (m[2] === 'pan') st.panTo = v
      else if (m[2] === 'reverb') st.sendR = v
      else if (m[2] === 'delay') st.sendD = v
      else if (m[2] === 'cutoff') {
        st.cutoff = v
        this.setTrackFilter(st)
      }
    }
  }

  private laneValue(l: { lane: SongLane; logs: number[] | null }, beat: number): number {
    const p = l.lane.points
    if (beat <= p[0][0]) return p[0][1]
    const last = p.length - 1
    if (beat >= p[last][0]) return p[last][1]
    let i = 0
    while (i < last && p[i + 1][0] <= beat) i++
    const [b0, v0] = p[i]
    const [b1, v1] = p[i + 1]
    if (l.lane.curve === 'step' || b1 <= b0) return v0
    const f = (beat - b0) / (b1 - b0)
    if (l.logs) return exp2(l.logs[i] + (l.logs[i + 1] - l.logs[i]) * f)
    return v0 + (v1 - v0) * f
  }

  // ---- notes ----

  private noteSample(beat: number): number {
    const sw = this.song.swing
    let b = beat
    if (sw > 0) {
      const step = beat * 4
      const r = Math.round(step)
      if (Math.abs(step - r) < 1e-6 && (r & 1) === 1) b += sw * 0.25
    }
    return Math.round(b * this.spb)
  }

  // Note-ons in [pos, pos + B): voices started at their sample offsets (rendered from there).
  private startNotes(st: TrackState, end: number, starts: { v: Voice; at: number }[]): void {
    const notes = st.t.notes
    if (!notes.length) return
    const L = this.loopBeats
    for (;;) {
      if (st.j >= notes.length) {
        if (!this.song.loop) return
        st.k++
        st.j = 0
      }
      const n = notes[st.j]
      const beat = n.t + st.k * L
      const s = this.noteSample(beat)
      if (s >= end || s >= this.length) return
      st.j++
      const gate = Math.max(1, Math.round(n.d * this.spb))
      const at = Math.max(0, s - this.pos)
      // ducking keys
      st.trigs.push(this.pos + at)
      st.trigLanes.push(n.m)
      if (st.t.mute) continue
      // mono instruments glide from the note still held
      if (MONO.has(st.t.inst.type)) {
        const held = st.voices.find((v) => !v.done)
        if (held && held.legato && this.song.tracks[st.idx].inst.type === 'bass') {
          held.legato(n.m, n.v, gate)
          continue
        }
      }
      if (st.t.inst.type === 'drums' && n.m === 42) chokeOpenHats(st.voices)
      const seed = mixSeed(st.seed, (st.k * 65536 + st.j) >>> 0)
      const voice = voiceFor(st.t.inst, n.m, n.v, gate, this.ctx, seed)
      if (!voice) continue
      if (st.voices.length >= MAX_VOICES) {
        // the oldest gives way
        const old = st.voices.shift()
        old?.release()
      }
      st.voices.push(voice)
      starts.push({ v: voice, at })
    }
  }

  private duckCurve(st: TrackState, out: Float32Array): boolean {
    const d = st.t.duck
    if (!d) return false
    const key = this.byId.get(d.by)
    if (!key) return false
    const A = Math.round(0.002 * this.sr)
    const R = Math.max(1, d.release * this.spb)
    let last = st.lastTrig
    let ti = 0
    const trigs = key.trigs
    const lane = d.lane
    for (let i = 0; i < B; i++) {
      const s = this.pos + i
      while (ti < trigs.length && trigs[ti] <= s) {
        if (lane === null || key.trigLanes[ti] === lane) last = trigs[ti]
        ti++
      }
      let g = 1
      if (last >= 0) {
        const age = s - last
        let shape = 0
        if (age < A) shape = age / A
        else if (age - A < R) {
          const u = 1 - (age - A) / R
          shape = u * u
        }
        g = 1 - d.depth * shape
      }
      out[i] = g
    }
    st.lastTrig = last
    return true
  }

  // ---- one block ----

  // Renders SONG_BLOCK samples into (L, R) at `at` and moves on.
  block(outL: Float32Array, outR: Float32Array, at = 0): void {
    const end = this.pos + B
    // 1. scheduled moves, then live ones (recorded where they land)
    while (this.next < this.sched.length && this.sched[this.next].s <= this.pos) this.apply(this.sched[this.next++])
    for (const c of this.pending) {
      this.apply(c)
      this.recorded.push({ s: this.pos, k: c.k, v: c.v })
    }
    this.pending.length = 0
    // 2. automation on every control nobody moved live
    if (this.lanes.length) {
      const beat = this.pos / this.spb
      for (const l of this.lanes) if (!this.overridden.has(l.lane.target)) this.apply({ s: this.pos, k: l.lane.target, v: this.laneValue(l, beat) })
    }
    // 3. notes
    const starts: { v: Voice; at: number }[] = []
    for (const st of this.tracks) {
      st.trigs.length = 0
      st.trigLanes.length = 0
      this.startNotes(st, end, starts)
    }
    const startAt = new Map<Voice, number>()
    for (const s of starts) startAt.set(s.v, s.at)
    // 4. tracks into decks
    for (const d of this.decks) {
      d.L.fill(0)
      d.R.fill(0)
      d.rvL.fill(0)
      d.rvR.fill(0)
      d.dlL.fill(0)
      d.dlR.fill(0)
    }
    const duck = this.duckBuf
    for (const st of this.tracks) {
      const L = st.L
      const R = st.R
      L.fill(0)
      R.fill(0)
      if (st.voices.length) {
        for (const v of st.voices) v.render(L, R, startAt.get(v) ?? 0, B)
        st.voices = st.voices.filter((v) => !v.done)
      }
      const ducked = this.duckCurve(st, duck)
      if (st.t.mute) continue
      if (st.filter) {
        const [fl, fr] = st.filter
        const mode = st.filterMode
        for (let i = 0; i < B; i++) {
          fl.run(L[i])
          fr.run(R[i])
          L[i] = mode === 'lp' ? fl.lp : mode === 'hp' ? fl.hp : fl.bp
          R[i] = mode === 'lp' ? fr.lp : mode === 'hp' ? fr.hp : fr.bp
        }
      }
      if (st.shifters && st.shiftMix > 0) {
        const [sl, sr] = st.shifters
        const mx = st.shiftMix
        for (let i = 0; i < B; i++) {
          L[i] = L[i] * (1 - mx) + sl.run(L[i], st.shiftRatio) * mx
          R[i] = R[i] * (1 - mx) + sr.run(R[i], st.shiftRatio) * mx
        }
      }
      if (st.drive > 0) {
        const pre = 1 + st.drive * 6
        const post = 1 / (1 + st.drive * 1.5)
        for (let i = 0; i < B; i++) {
          L[i] = softClip(L[i] * pre) * post
          R[i] = softClip(R[i] * pre) * post
        }
      }
      // gain and pan glide across the block (no zipper noise)
      const d = this.decks[st.t.deck]
      const [gl0, gr0] = panGains(st.pan)
      const [gl1, gr1] = panGains(st.panTo)
      const g0 = st.gain
      const g1 = st.gainTo
      for (let i = 0; i < B; i++) {
        const f = (i + 1) / B
        const g = (g0 + (g1 - g0) * f) * (ducked ? duck[i] : 1)
        const l = L[i] * g * (gl0 + (gl1 - gl0) * f)
        const r = R[i] * g * (gr0 + (gr1 - gr0) * f)
        d.L[i] += l
        d.R[i] += r
        if (st.sendR > 0) {
          d.rvL[i] += l * st.sendR
          d.rvR[i] += r * st.sendR
        }
        if (st.sendD > 0) {
          d.dlL[i] += l * st.sendD
          d.dlR[i] += r * st.sendD
        }
      }
      st.gain = g1
      st.pan = st.panTo
    }
    // 5. decks: DJ filter, key shift, moves, then the crossfader
    const mL = this.mL
    const mR = this.mR
    mL.fill(0)
    mR.fill(0)
    this.rvL.fill(0)
    this.rvR.fill(0)
    this.dlL.fill(0)
    this.dlR.fill(0)
    const [a0, b0] = xfadeGains(this.xfade, this.song.xfadeCurve)
    const [a1, b1] = xfadeGains(this.xfadeTo, this.song.xfadeCurve)
    for (let di = 0; di < 2; di++) {
      const d = this.decks[di]
      d.filter.run(d.L, d.R, 0, B)
      const want = d.pitch !== 0 ? 1 : 0
      if (want || d.shiftOn > 0) {
        const ratio = semis(d.pitch)
        const step = 1 / (0.016 * this.sr)
        for (let i = 0; i < B; i++) {
          if (d.shiftOn < want) d.shiftOn = Math.min(1, d.shiftOn + step)
          else if (d.shiftOn > want) d.shiftOn = Math.max(0, d.shiftOn - step)
          const sl = d.shift[0].run(d.L[i], ratio)
          const sr = d.shift[1].run(d.R[i], ratio)
          d.L[i] = d.L[i] * (1 - d.shiftOn) + sl * d.shiftOn
          d.R[i] = d.R[i] * (1 - d.shiftOn) + sr * d.shiftOn
        }
      }
      d.fx.run(d.L, d.R, 0, B)
      const x0 = (di === 0 ? a0 : b0) * d.gain
      const x1 = (di === 0 ? a1 : b1) * d.gainTo
      for (let i = 0; i < B; i++) {
        const g = x0 + (x1 - x0) * ((i + 1) / B)
        mL[i] += d.L[i] * g
        mR[i] += d.R[i] * g
        this.rvL[i] += d.rvL[i] * g
        this.rvR[i] += d.rvR[i] * g
        this.dlL[i] += d.dlL[i] * g
        this.dlR[i] += d.dlR[i] * g
      }
      d.gain = d.gainTo
    }
    this.xfade = this.xfadeTo
    // 6. master: echo and reverb returns, DJ filter, gain, saturator
    this.echo.run(this.dlL, this.dlR, mL, mR, 0, B, this.master.delay * 2)
    this.verb.run(this.rvL, this.rvR, mL, mR, 0, B, this.master.reverb * 2)
    this.master.filter.run(mL, mR, 0, B)
    const M = this.master
    for (let i = 0; i < B; i++) {
      const g = (M.gain + (M.gainTo - M.gain) * ((i + 1) / B)) * 0.4
      outL[at + i] = softClip(mL[i] * g)
      outR[at + i] = softClip(mR[i] * g)
    }
    M.gain = M.gainTo
    this.pos = end
  }

  private duckBuf = new Float32Array(B)

}

// ---- offline ----

export interface RenderSongOptions {
  sampleRate: number
  seconds: number // how long the song plays here (a clip's length); 0: its own length (plus a tail when it doesn't loop)
  samples?: Map<string, Float32Array>
  take?: readonly SongTakeEvent[]
}

// How long a song renders for a clip that has `room` seconds left in the video.
export function songRenderSeconds(song: MotionSong, room: number): number {
  const own = songSeconds(song) + (song.loop ? 0 : TAIL_SECONDS)
  if (!(room > 0)) return own
  return song.loop ? room : Math.min(room, own)
}

// The whole song as two channels, `seconds` long. Same song, take and recordings: same samples.
export function renderSong(song: MotionSong, o: RenderSongOptions): { left: Float32Array; right: Float32Array } {
  const sr = Math.round(o.sampleRate)
  const seconds = o.seconds > 0 ? o.seconds : songRenderSeconds(song, 0)
  const total = Math.max(1, Math.round(seconds * sr))
  const eng = new SongEngine(song, { sampleRate: sr, samples: o.samples, take: o.take, length: total })
  const blocks = Math.ceil(total / B)
  const L = new Float32Array(blocks * B)
  const R = new Float32Array(blocks * B)
  for (let b = 0; b < blocks; b++) eng.block(L, R, b * B)
  return { left: L.subarray(0, total), right: R.subarray(0, total) }
}

