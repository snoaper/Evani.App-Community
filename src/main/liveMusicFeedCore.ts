// The music player's way into the stream (src/shared/liveMusicPlayer.ts): a named pipe the stream
// helper's soundtrack decoder reads as one endless WAV file. The window sends its music as 16-bit stereo
// at 48 kHz while viewers should hear it; whatever arrives goes to the reader that is connected now. When
// nothing arrives the decoder waits and the helper fills the stream's music channel with silence, so the
// stream never waits on the window. No Electron here (scripts/live-music-player-check.mjs uses it as it is).
//
//   - every reader gets the WAV header and 0.1 s of silence first (so the decoder starts at once);
//   - the music waits in a short queue of its own and goes down the pipe a little at a time, as the
//     decoder takes it; should the queue pass FEED_MAX_QUEUE (the window ran ahead), its oldest music is
//     dropped down to FEED_KEEP, so the delay stays short and never sits at the edge;
//   - when the music starts (or comes back after a pause) the first FEED_PRIME is gathered before any of it
//     goes, so the helper has a cushion from the first moment and a late block never leaves a gap;
//   - the helper's own file check opens the pipe once and closes it: that reader is simply let go.

import net from 'node:net'
import { FEED_CHANNELS, FEED_RATE, wavStreamHeader } from '../shared/liveMusicPlayer'

const BYTES_PER_S = FEED_RATE * FEED_CHANNELS * 2
export const FEED_MAX_QUEUE = Math.round(BYTES_PER_S * 0.4)
export const FEED_KEEP = Math.round(BYTES_PER_S * 0.1)
export const FEED_PRIME = Math.round(BYTES_PER_S * 0.3)
const GAP_MS = 250 // no music for this long: the next is a fresh start (primed again)
const IN_FLIGHT = 8192 // what may wait in the socket itself (about 40 ms)

export interface MusicFeed {
  path: string // \\.\pipe\…, the "file" the helper's decoder opens
  write: (pcm: Uint8Array) => boolean // false: no reader yet (nothing is kept for later)
  connected: () => boolean
  stats: () => { readers: number; sent: number; dropped: number; queued: number; inflight: number }
  close: () => void
}

export function createMusicFeed(name: string): Promise<MusicFeed> {
  const path = `\\\\.\\pipe\\${name}`
  let cur: net.Socket | null = null
  let readers = 0
  let sent = 0
  let dropped = 0
  let queue: Uint8Array[] = []
  let queued = 0
  let priming = true
  let lastWrite = 0
  const pump = () => {
    const s = cur
    if (!s || s.destroyed || !s.writable) return
    if (priming) {
      if (queued < FEED_PRIME) return
      priming = false
    }
    while (queue.length && s.writableLength < IN_FLIGHT) {
      const c = queue.shift() as Uint8Array
      queued -= c.byteLength
      s.write(c)
      sent += c.byteLength
    }
  }
  const timer = setInterval(pump, 10)
  timer.unref?.()
  const server = net.createServer((sock) => {
    readers++
    sock.on('error', () => undefined)
    sock.on('close', () => {
      if (cur === sock) cur = null
    })
    const lead = new Uint8Array(44 + Math.round(BYTES_PER_S / 10))
    lead.set(wavStreamHeader(), 0)
    sock.write(lead)
    // the newest reader is the decoder (an earlier one was a file check, or a decoder that was stopped)
    if (cur && cur !== sock) cur.destroy()
    cur = sock
    queue = []
    queued = 0
    priming = true
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      server.on('error', () => undefined)
      resolve({
        path,
        write: (pcm) => {
          const s = cur
          if (!s || s.destroyed || !s.writable) return false
          const now = Date.now()
          if (now - lastWrite > GAP_MS) {
            // a fresh start: anything left from before is stale, and this start is gathered first
            dropped += queued
            queue = []
            queued = 0
            priming = true
          }
          lastWrite = now
          queue.push(pcm)
          queued += pcm.byteLength
          if (queued > FEED_MAX_QUEUE) {
            while (queue.length > 1 && queued - queue[0].byteLength >= FEED_KEEP) {
              const c = queue.shift() as Uint8Array
              queued -= c.byteLength
              dropped += c.byteLength
            }
          }
          pump()
          return true
        },
        connected: () => !!cur && !cur.destroyed,
        stats: () => ({ readers, sent, dropped, queued, inflight: cur && !cur.destroyed ? cur.writableLength : 0 }),
        close: () => {
          clearInterval(timer)
          cur?.destroy()
          cur = null
          queue = []
          server.close()
        }
      })
    })
  })
}
