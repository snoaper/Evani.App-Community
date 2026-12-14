// Evani.motion Audio's live stream: the song engine started at any moment and read out in chunks of
// any size (the live decks' worker, src/renderer/src/motion/song.worker.ts). It catches up from the
// song's start to that moment (so every note, tail and DJ move is where the export has it) and
// drops the part of the first block before it; a start before the song gives silence first. With
// no live moves the chunks are, sample for sample, the same as renderSong's (tests/motionSongClip.test.mjs).
// Pure: no DOM, no clock.

import { SongEngine, type SongDeckView } from './motionSongEngine'
import { MOMENTARY, SONG_BLOCK, type MotionSong, type SongTakeEvent } from './motionSong'

export interface SongStreamOptions {
  sampleRate: number
  samples?: Map<string, Float32Array>
  take?: readonly SongTakeEvent[]
  length: number // samples the song plays for (the clip's length)
  from: number // the song's own sample to start at; below 0: that much silence first
  chunk: number // samples per chunk
}

export class SongStream {
  readonly chunk: number
  private eng: SongEngine
  private lead = 0
  private skip = 0
  private bL = new Float32Array(SONG_BLOCK)
  private bR = new Float32Array(SONG_BLOCK)
  private carryL = new Float32Array(0)
  private carryR = new Float32Array(0)
  private momentOn = new Set<string>()

  constructor(song: MotionSong, o: SongStreamOptions) {
    this.eng = new SongEngine(song, { sampleRate: o.sampleRate, samples: o.samples, take: o.take, length: o.length })
    this.chunk = Math.max(SONG_BLOCK, Math.round(o.chunk))
    if (o.from < 0) this.lead = -Math.round(o.from)
    else {
      const from = Math.min(Math.round(o.from), this.eng.length)
      const start = Math.floor(from / SONG_BLOCK) * SONG_BLOCK
      while (this.eng.pos < start) this.eng.block(this.bL, this.bR, 0)
      this.skip = from - start
    }
  }

  // The engine's next block start (where a live move lands).
  get pos(): number {
    return this.eng.pos
  }

  view(): SongDeckView {
    return this.eng.view()
  }

  next(): { L: Float32Array; R: Float32Array } {
    const size = this.chunk
    const L = new Float32Array(size)
    const R = new Float32Array(size)
    const quiet = Math.min(this.lead, size)
    let n = quiet
    this.lead -= quiet
    if (n < size && this.carryL.length) {
      const k = Math.min(this.carryL.length, size - n)
      L.set(this.carryL.subarray(0, k), n)
      R.set(this.carryR.subarray(0, k), n)
      this.carryL = this.carryL.subarray(k)
      this.carryR = this.carryR.subarray(k)
      n += k
    }
    const { bL, bR } = this
    while (n < size && this.eng.pos < this.eng.length) {
      bL.fill(0)
      bR.fill(0)
      this.eng.block(bL, bR, 0)
      const a = this.skip
      this.skip = 0
      const k = Math.min(SONG_BLOCK - a, size - n)
      L.set(bL.subarray(a, a + k), n)
      R.set(bR.subarray(a, a + k), n)
      n += k
      if (a + k < SONG_BLOCK) {
        this.carryL = bL.slice(a + k)
        this.carryR = bR.slice(a + k)
      }
    }
    return { L, R }
  }

  // A live move: it lands on the engine's next block and is recorded there.
  control(k: string, v: number): void {
    const m = /^deck[AB]\.(\w+)$/.exec(k)
    if (m && (MOMENTARY as readonly string[]).includes(m[1])) {
      if (v > 0) this.momentOn.add(k)
      else this.momentOn.delete(k)
    }
    this.eng.control(k, v)
  }

  // The moves recorded so far; a stutter, brake or scratch still held is let go here, so it doesn't run on.
  take(): SongTakeEvent[] {
    const t = this.eng.take()
    for (const k of this.momentOn) t.push({ s: this.eng.pos, k, v: 0 })
    return t
  }
}
