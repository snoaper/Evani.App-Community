// Evani.motion Audio's live decks, the engine half (src/renderer/src/motion/songLive.ts starts one
// per live run): the song engine (shared/motionSongEngine.ts, the same code the export renders
// with) runs here, off the window's thread, as a SongStream (shared/motionSongStream.ts): it
// catches up from the song's start to the playhead, then renders the next chunk each time the
// window asks for one, a little ahead of what is heard. Knob moves land on the next block the
// engine renders and are recorded there, so a saved take replays offline sample for sample.

import { provideSongSamples, songSamplesAt, type Pcm } from '../../../shared/motionAudio'
import type { SongDeckView } from '../../../shared/motionSongEngine'
import { SongStream } from '../../../shared/motionSongStream'
import type { MotionSong, SongTakeEvent } from '../../../shared/motionSong'

export type SongWorkerIn =
  | {
      type: 'start'
      song: MotionSong
      take: SongTakeEvent[]
      samples: [string, Pcm][]
      sampleRate: number
      length: number // samples the song plays for (the clip's length)
      from: number // the song's own sample to start at; below 0: that much silence first
      chunk: number // samples per chunk
    }
  | { type: 'more'; n: number }
  | { type: 'control'; k: string; v: number }
  | { type: 'stop' }

export type SongWorkerOut =
  | { type: 'ready' }
  | { type: 'chunk'; L: Float32Array; R: Float32Array; view: SongDeckView; pos: number }
  | { type: 'take'; take: SongTakeEvent[] }
  | { type: 'error'; error: string }

const post = (m: SongWorkerOut, t: Transferable[] = []) => (self as unknown as Worker).postMessage(m, t)

let stream: SongStream | null = null

self.onmessage = (e: MessageEvent<SongWorkerIn>) => {
  const m = e.data
  try {
    if (m.type === 'start') {
      provideSongSamples(new Map(m.samples), m.sampleRate)
      stream = new SongStream(m.song, { sampleRate: m.sampleRate, samples: songSamplesAt(m.song, m.sampleRate), take: m.take, length: m.length, from: m.from, chunk: m.chunk })
      post({ type: 'ready' })
      return
    }
    const s = stream
    if (!s) return
    if (m.type === 'more') {
      for (let i = 0; i < Math.max(1, Math.min(32, m.n)); i++) {
        const { L, R } = s.next()
        post({ type: 'chunk', L, R, view: s.view(), pos: s.pos }, [L.buffer, R.buffer])
      }
    } else if (m.type === 'control') s.control(m.k, m.v)
    else if (m.type === 'stop') {
      post({ type: 'take', take: s.take() })
      stream = null
    }
  } catch (err) {
    post({ type: 'error', error: err instanceof Error ? err.message : String(err) })
  }
}
