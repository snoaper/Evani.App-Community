// The Layout panel's moving screen picture (src/shared/liveStagePreview.ts): one small ffmpeg that
// captures the shared screen as the stream does (liveStreamCore.ts screenFeedArgs) and sends JPEG
// pictures over a WebSocket on this computer only (a secret address, and only this app's window or
// pages on this computer: phoneCamCore.ts previewOriginAllowed). It runs only while the Live Stream
// tab is on screen with its Layout preview open; liveStream.ts says what it wants (`set`), and the
// same wish twice changes nothing. Below normal priority, so it never competes with a stream.
// When the capture fails it tries again later and later (2, 4, 8, 16, 32 s), then waits for a new
// wish, and tells the window one plain line over the same socket (a text message: {"note": ...}).
// A wish can also carry only a note (the picked screen is gone): then nothing is started.
// No Electron (scripts/live-preview-check.mjs runs it in plain Node).

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type net from 'node:net'
import os from 'node:os'
import type { ChildProcess } from 'node:child_process'
import { WebSocketServer, type WebSocket } from 'ws'
import { previewOriginAllowed } from './phoneCamCore'
import { createMjpegSplitter } from '../shared/liveStagePreview'

export interface StageFeedDeps {
  spawn(args: string[]): ChildProcess | null // ffmpeg with these arguments (null: no ffmpeg yet)
  log?(line: string): void
  retryMs?: readonly number[] // the waits before each new try after a failure (tests: shorter)
}

export interface StageFeedWant {
  key: string // what is captured, at what size and rate: a new key restarts the capture
  args: string[]
  note?: string // nothing to capture: say this instead (the picked screen or window is gone)
}

export const FEED_RETRY_MS: readonly number[] = [2000, 4000, 8000, 16000, 32000]

// What ffmpeg said that matters: Windows' own reason first. Its last lines (the encoder that never
// got a picture, "Nothing was written…") are the same for every failure, so they say nothing.
const NOISE = /Task finished with error code|Terminating thread with return code|Nothing was written into output file|Could not open encoder before EOF|^\s*$/i
export function feedErrorText(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim())
  const useful = lines.filter((l) => !NOISE.test(l))
  return (useful.length ? useful : lines).join(' ').replace(/\s+/g, ' ').trim().slice(0, 400)
}

// The one plain line for the window.
export function feedProblemWords(stderr: string, retryInMs: number | null): string {
  const gone = /graphics capture|capture source|Capture item closed|0x80070057|0x887A0005/i.test(stderr)
  const what = gone ? 'Can’t capture the picked screen or window.' : 'Can’t show the shared screen’s picture.'
  if (retryInMs !== null) return `${what} Trying again in ${Math.max(1, Math.round(retryInMs / 1000))} s.`
  return gone ? `${what} Pick it again under What to share.` : `${what} Open another tab and come back to try again.`
}

// The pick is saved between sessions, but Windows gives screens and windows new numbers after a
// restart or a closed window: the feed captures only what is in the current list (as going live
// checks). 'wait': the list isn't in yet (its refresh asks again); 'gone': say so, capture nothing.
export const PICK_GONE_NOTE = 'The picked screen or window isn’t there any more. Pick it again under What to share.'
export function stagePick(o: { kind: 'monitor' | 'window' | 'test'; sourceId: string; listIds: readonly string[] }): 'ok' | 'wait' | 'gone' {
  if (o.kind === 'test') return 'ok'
  if (!o.listIds.length) return 'wait'
  return o.listIds.includes(o.sourceId) ? 'ok' : 'gone'
}

const SLOW_SOCKET_BYTES = 1 << 20 // a window this far behind skips pictures instead of queueing them

export function createStageFeed(d: StageFeedDeps) {
  let server: { http: http.Server; wss: WebSocketServer; port: number; token: string } | null = null
  const viewers = new Set<WebSocket>()
  let proc: ChildProcess | null = null
  let key: string | null = null
  let last: Buffer | null = null // the newest picture: a window that connects gets it at once
  let pictures = 0
  let restartTimer: NodeJS.Timeout | null = null
  let generation = 0 // the newest `set`: an older one still opening the socket gives way
  let failures = 0 // tries in a row that ended without a picture
  let gaveUp = false // out of tries: waits for a new wish
  let note: string | null = null // what the window shows instead of the picture
  const waits = d.retryMs ?? FEED_RETRY_MS

  function setNote(next: string | null): void {
    if (next === note) return
    note = next
    const msg = JSON.stringify({ note })
    for (const ws of viewers) if (ws.readyState === ws.OPEN) ws.send(msg)
  }

  async function open(): Promise<void> {
    if (server) return
    const token = randomBytes(16).toString('hex')
    const h = http.createServer((_q, r) => {
      r.writeHead(404)
      r.end()
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 })
    h.on('upgrade', (req, socket, head) => {
      if (req.url !== `/${token}` || !previewOriginAllowed(String(req.headers.origin ?? ''))) {
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        viewers.add(ws)
        ws.on('close', () => viewers.delete(ws))
        ws.on('error', () => viewers.delete(ws))
        if (note) ws.send(JSON.stringify({ note }))
        else if (last) ws.send(last)
      })
    })
    await new Promise<void>((resolve, reject) => {
      h.once('error', reject)
      h.listen(0, '127.0.0.1', () => resolve())
    })
    server = { http: h, wss, port: (h.address() as net.AddressInfo).port, token }
  }

  const running = (p: ChildProcess | null): p is ChildProcess => !!p && p.exitCode === null && p.signalCode === null

  function stopProc(): void {
    if (restartTimer) clearTimeout(restartTimer)
    restartTimer = null
    const p = proc
    proc = null
    if (running(p)) {
      try {
        p.kill()
      } catch {
        // Gone already.
      }
    }
  }

  function start(want: StageFeedWant): void {
    const p = d.spawn(want.args)
    if (!p) return
    proc = p
    try {
      if (p.pid) os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // It may already be gone.
    }
    let made = 0
    const split = createMjpegSplitter((jpeg) => {
      pictures++
      if (!made++) {
        failures = 0
        setNote(null)
      }
      const msg = Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength)
      last = msg
      for (const ws of viewers) if (ws.readyState === ws.OPEN && ws.bufferedAmount < SLOW_SOCKET_BYTES) ws.send(msg)
    })
    p.stdout?.on('data', (c: Buffer) => split(c))
    let err = ''
    p.stderr?.on('data', (c) => (err = (err + c).slice(-4000)))
    p.on('exit', (code) => {
      if (proc !== p) return // stopped on purpose
      proc = null
      // a window closed or the screen changed: try again later and later, while it is still wanted
      failures = made ? 1 : failures + 1
      const wait = failures <= waits.length ? waits[failures - 1] : null
      d.log?.(`stage preview: the screen feed stopped (${code ?? 'signal'}): ${feedErrorText(err)}${wait === null ? ' (no more tries until what is shared changes)' : ` (next try in ${Math.round(wait / 1000)} s)`}`)
      // a feed that showed pictures and then stopped (a window closed) tries once before it says so
      if (!made || wait === null) setNote(feedProblemWords(err, wait))
      if (wait === null) {
        gaveUp = true
        return
      }
      restartTimer = setTimeout(() => {
        restartTimer = null
        if (key === want.key && !proc) start(want)
      }, wait)
      restartTimer.unref?.()
    })
  }

  return {
    // What the preview wants now (null: nothing). Returns the address for the window.
    async set(want: StageFeedWant | null): Promise<string | null> {
      const gen = ++generation
      if (!want) {
        key = null
        last = null
        failures = 0
        gaveUp = false
        setNote(null)
        stopProc()
        return url()
      }
      await open()
      if (gen !== generation) return url()
      if (want.key === key && (running(proc) || restartTimer || gaveUp || want.note)) return url()
      stopProc()
      key = want.key
      last = null
      failures = 0
      gaveUp = false
      if (want.note) {
        setNote(want.note)
        return url()
      }
      setNote(null)
      start(want)
      return url()
    },
    url,
    // The address, the socket open even before there is anything to capture (the screen list still
    // loading): the window connects once and the pictures or the note come when they are ready.
    async ready(): Promise<string | null> {
      await open()
      return url()
    },
    running: () => running(proc),
    pictures: () => pictures,
    note: () => note,
    failures: () => failures,
    viewers: () => viewers.size,
    close(): void {
      key = null
      stopProc()
      for (const ws of viewers) ws.close()
      viewers.clear()
      server?.wss.close()
      server?.http.close()
      server = null
    }
  }

  function url(): string | null {
    // localhost: the window's content rules allow ws://localhost:* only (src/renderer/index.html)
    return server ? `ws://localhost:${server.port}/${server.token}` : null
  }
}
export type StageFeed = ReturnType<typeof createStageFeed>
