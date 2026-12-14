// The Layout panel's moving screen picture (LiveLayoutPanel.tsx): JPEG pictures from
// src/main/liveStageFeedCore.ts over a WebSocket on this computer, drawn into a canvas at most
// `maxFps` times a second (the newest picture wins; older ones are dropped, never queued).
// Main may send one plain line instead (text: {"note": "..."}, {"note": null} clears it): the
// capture failed or the picked screen is gone. A socket that won't open is tried again later and
// later (1.5 s up to 15 s), and after three refusals the window says so in one line.

import { frameGate } from '../../shared/liveStagePreview'

export interface ScreenFeedHandle {
  close: () => void
  pictures: () => number // pictures drawn so far
}

export const FEED_UNREACHABLE = 'Can’t reach the shared screen’s picture on this PC.'

export function openScreenFeed(url: string, canvas: HTMLCanvasElement, maxFps: () => number, onPicture?: () => void, onNote?: (note: string | null) => void): ScreenFeedHandle {
  const ctx = canvas.getContext('2d', { alpha: false })
  const gate = frameGate(maxFps)
  let ws: WebSocket | null = null
  let closed = false
  // Decoded pictures waiting for the screen's next refresh, oldest first. Two at most: on a busy PC
  // decodes come back in bursts, and keeping one spare lets the next refresh show it instead of
  // dropping it (one refresh later at most); a third pushes the oldest out.
  const queue: ImageBitmap[] = []
  const QUEUE_MAX = 2
  let queuedSeq = 0 // the newest picture queued: an older decode that comes back late is dropped
  let seq = 0
  let inFlight = 0
  let raf = 0
  let retry: ReturnType<typeof setTimeout> | null = null
  let drawn = 0
  let refused = 0 // connections in a row that closed before they opened

  const draw = (now: number) => {
    raf = 0
    if (!queue.length) return
    if (!gate(now)) {
      raf = requestAnimationFrame(draw)
      return
    }
    const b = queue.shift() as ImageBitmap
    if (queue.length) raf = requestAnimationFrame(draw)
    if (ctx && !closed) {
      if (canvas.width !== b.width || canvas.height !== b.height) {
        canvas.width = b.width
        canvas.height = b.height
      }
      ctx.drawImage(b, 0, 0)
      drawn++
      onPicture?.()
    }
    b.close()
  }
  // A few pictures decode at once (each decode takes a while to come back, more so on a busy PC);
  // one that comes back after a newer one is dropped.
  const MAX_IN_FLIGHT = 3
  // (a picture that arrives while all are busy waits, the newest only: a screen that then goes still
  // still shows its last picture)
  let waiting: Blob | null = null
  const decode = (blob: Blob) => {
    if (closed) return
    if (inFlight >= MAX_IN_FLIGHT) {
      waiting = blob
      return
    }
    const mine = ++seq
    inFlight++
    const done = () => {
      inFlight--
      const w = waiting
      waiting = null
      if (w) decode(w)
    }
    createImageBitmap(blob).then(
      (bmp) => {
        if (closed || mine <= queuedSeq) bmp.close()
        else {
          queue.push(bmp)
          queuedSeq = mine
          while (queue.length > QUEUE_MAX) queue.shift()?.close()
          if (!raf) raf = requestAnimationFrame(draw)
        }
        done()
      },
      () => done()
    )
  }
  const connect = () => {
    if (closed) return
    let opened = false
    ws = new WebSocket(url)
    ws.binaryType = 'blob'
    ws.onopen = () => {
      opened = true
      if (refused >= 3) onNote?.(null)
      refused = 0
    }
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const m = JSON.parse(ev.data) as { note?: unknown }
          onNote?.(typeof m.note === 'string' && m.note ? m.note.slice(0, 200) : null)
        } catch {
          // Not a note.
        }
        return
      }
      if (!(ev.data instanceof Blob)) return
      decode(ev.data.type ? ev.data : new Blob([ev.data], { type: 'image/jpeg' }))
    }
    ws.onclose = () => {
      ws = null
      if (closed) return
      if (!opened && ++refused === 3) onNote?.(FEED_UNREACHABLE)
      retry = setTimeout(connect, opened ? 1500 : Math.min(15_000, 1500 * 2 ** Math.min(refused, 4)))
    }
  }
  connect()
  return {
    close: () => {
      closed = true
      if (retry) clearTimeout(retry)
      if (raf) cancelAnimationFrame(raf)
      for (const b of queue.splice(0)) b.close()
      ws?.close()
    },
    pictures: () => drawn
  }
}
