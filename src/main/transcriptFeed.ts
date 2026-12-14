// One shared, incremental read of Claude Code's transcripts for everything in
// Evani.App that adds up usage.
//
// Two readers used to walk the same ~/.claude/projects folder on their own
// clocks: the per-agent usage (agentUsage.ts, every 10 s while the window was
// open and every minute otherwise) and the long-term history (usageHistory.ts,
// every minute). Each listed every transcript, asked for each one's size and
// read what was added. Now there is one scan per account:
//   - the folder is listed and every transcript sized once,
//   - each file is read once, from the earliest point any listener still needs,
//   - every listener is handed the messages it hasn't seen (each keeps its own
//     position in each file, so its numbers are what they were when it did its
//     own reading),
//   - a scan that is recent enough is reused instead of repeated.
//
// No Electron imports: usageHistory.ts is also run by scripts, and
// tests/usageScan.test.mjs loads this directly.

import fs from 'node:fs'
import path from 'node:path'
import { lineUsage, type MessageUsage } from '../shared/usageCost'
import { projectsDirFor } from './accountDirs'

// Bytes searched (without a break) at a time; a longer line grows the buffer.
const CHUNK = 1024 * 1024
const MAX_LINE = 64 * 1024 * 1024
const PATTERN = Buffer.from('"usage":{')

export interface FileInfo {
  size: number
  mtimeMs: number
}

// Where a reader is in one transcript: bytes read (always at the start of a
// line), and whether it is inside a line too long to read.
export interface Position {
  offset: number
  skipping: boolean
}

// Something that adds up transcripts. It owns its positions and its numbers.
export interface TranscriptListener {
  // Called once per scan, after the folder is listed and before anything is read.
  listed?(files: Map<string, FileInfo>, startedAt: number): void
  // Does it want this file read? (agentUsage leaves old, unknown transcripts alone.)
  wants(file: string, info: FileInfo, startedAt: number): boolean
  // How far it has read this file (a new file starts at 0).
  position(file: string): Position
  // The file is shorter than its position (replaced or cut short): start over.
  rewind(file: string): void
  // A message on a line it hadn't seen yet.
  message(file: string, msg: MessageUsage): void
  // It has now read this file up to `position`.
  moved(file: string, position: Position): void
}

export interface ScanResult {
  files: Map<string, FileInfo>
  startedAt: number
}

const pauseSoon = () => new Promise<void>((resolve) => setImmediate(resolve))

// Read whatever has been added to a transcript from `from` to `size`. Only
// lines with a "usage" object are decoded and parsed. `onMessage` gets each
// message with the offset just after its line; `onMoved` hears how far the
// read has got after each chunk. Returns where it stopped.
export async function readTranscriptRange(
  file: string,
  from: Position,
  size: number,
  onMessage: (msg: MessageUsage, endOffset: number) => void,
  onMoved?: (position: Position) => void,
  pause: () => Promise<void> = pauseSoon
): Promise<Position> {
  let offset = from.offset
  let skipping = from.skipping
  if (offset >= size) return { offset, skipping }
  const fh = await fs.promises.open(file, 'r')
  try {
    let buf = Buffer.alloc(Math.min(CHUNK, Math.max(64 * 1024, size - offset)))
    while (offset < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - offset), offset)
      if (!bytesRead) break
      if (skipping) {
        const nl = buf.subarray(0, bytesRead).indexOf(10)
        offset += nl < 0 ? bytesRead : nl + 1
        skipping = nl < 0
        onMoved?.({ offset, skipping })
        continue
      }
      const end = buf.subarray(0, bytesRead).lastIndexOf(10)
      if (end < 0) {
        if (offset + bytesRead >= size) break // an unfinished last line: wait for the rest
        if (buf.length >= MAX_LINE) {
          offset += bytesRead
          skipping = true
          onMoved?.({ offset, skipping })
        } else buf = Buffer.alloc(Math.min(MAX_LINE, buf.length * 2))
        continue
      }
      let i = 0
      while (i <= end) {
        const at = buf.indexOf(PATTERN, i)
        if (at < 0 || at > end) break
        const start = buf.lastIndexOf(10, at) + 1
        let stop = buf.indexOf(10, at)
        if (stop < 0 || stop > end) stop = end
        const msg = lineUsage(buf.toString('utf8', start, stop))
        if (msg) onMessage(msg, offset + stop + 1)
        i = stop + 1
      }
      offset += end + 1
      onMoved?.({ offset, skipping })
      await pause() // keep the app responsive during a big first read
    }
  } finally {
    await fh.close()
  }
  return { offset, skipping }
}

// Every transcript under a projects folder with its size and time.
export async function listTranscripts(dir: string): Promise<Map<string, FileInfo>> {
  const out = new Map<string, FileInfo>()
  let names: string[]
  try {
    names = await fs.promises.readdir(dir, { recursive: true })
  } catch {
    return out // no Claude Code projects folder yet
  }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const file = path.join(dir, name)
    try {
      const stat = await fs.promises.stat(file)
      out.set(file, { size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      // Vanished between listing and stat.
    }
  }
  return out
}

export class TranscriptFeed {
  private listeners: TranscriptListener[] = []
  private version = 0 // changes when a listener is added
  private running: { promise: Promise<ScanResult>; version: number } | null = null
  private last: { result: ScanResult; at: number; version: number } | null = null
  scans = 0 // real scans so far (for tests and measuring)

  private dir: () => string
  private now: () => number
  private pause: () => Promise<void>

  constructor(dir: () => string, now: () => number = () => Date.now(), pause: () => Promise<void> = pauseSoon) {
    this.dir = dir
    this.now = now
    this.pause = pause
  }

  // A new listener has read nothing yet: the next scan is a real one.
  listen(listener: TranscriptListener): void {
    this.listeners.push(listener)
    this.version++
  }

  // Bring every listener up to date. A scan no older than `maxAgeMs` is reused
  // (0 = always scan); one already under way is joined.
  async scan(maxAgeMs = 0): Promise<ScanResult> {
    for (;;) {
      if (this.running) {
        const current = this.running
        const result = await current.promise
        // A listener added after that scan began wasn't served by it: go again.
        if (current.version === this.version) return result
        continue
      }
      if (maxAgeMs > 0 && this.last && this.last.version === this.version && this.now() - this.last.at < maxAgeMs) return this.last.result
      const version = this.version
      const promise = this.run().then(
        (result) => {
          this.last = { result, at: this.now(), version }
          return result
        }
      )
      const entry = { promise, version }
      this.running = entry
      try {
        return await promise
      } finally {
        if (this.running === entry) this.running = null
      }
    }
  }

  private async run(): Promise<ScanResult> {
    this.scans++
    const startedAt = this.now()
    const listeners = [...this.listeners]
    const files = await listTranscripts(this.dir())
    for (const l of listeners) l.listed?.(files, startedAt)
    for (const [file, info] of files) {
      const active = listeners.filter((l) => l.wants(file, info, startedAt))
      if (!active.length) continue
      const start = active.map((l) => {
        let p = l.position(file)
        if (info.size < p.offset) {
          l.rewind(file)
          p = l.position(file)
        }
        return { ...p }
      })
      // The file is read once, from the earliest place any listener still needs.
      let first = -1
      start.forEach((p, i) => {
        if (p.offset < info.size && (first < 0 || p.offset < start[first].offset)) first = i
      })
      if (first < 0) continue
      const from = start[first]
      try {
        await readTranscriptRange(
          file,
          from,
          info.size,
          (msg, end) => {
            active.forEach((l, i) => {
              if (end > start[i].offset) l.message(file, msg)
            })
          },
          (position) => {
            active.forEach((l, i) => {
              if (start[i].offset < position.offset) l.moved(file, position)
            })
          },
          this.pause
        )
      } catch {
        // Locked or vanished: try again next time.
      }
    }
    return { files, startedAt }
  }
}

const feeds = new Map<string, TranscriptFeed>()

// The shared feed for one Claude account's transcripts.
export function feedFor(account?: string): TranscriptFeed {
  const key = account ?? ''
  let feed = feeds.get(key)
  if (!feed) {
    feed = new TranscriptFeed(() => projectsDirFor(account))
    feeds.set(key, feed)
  }
  return feed
}
