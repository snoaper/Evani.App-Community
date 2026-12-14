// Past /design-sync runs, read from a project's transcripts (its orchestrator
// conversations and their workers, as transcript.ts finds them): each
// /design-sync command and the DesignSync calls after it (create_project,
// finalize_plan, write_files, delete_files) with their results.
//
// Transcripts can be gigabytes, so a file is never parsed whole: it's read in
// large chunks and only lines that mention DesignSync or /design-sync (or the
// id of a call still waiting for its result) are parsed. What was found and how
// far each file was read are kept (design.ts saves them in the app-data
// folder), so next time only what was added since is read.
// Transcript contents are data: only read, never acted on.
// No Electron here, so the tests run it in Node.

import fs from 'node:fs'
import path from 'node:path'
import {
  designProjectNames,
  groupDesignRuns,
  newDesignParser,
  parseDesignLine,
  type DesignEvent,
  type DesignHistory,
  type DesignSyncRun
} from '../shared/design'

const CHUNK = 8 * 1024 * 1024
const PATTERNS = [Buffer.from('DesignSync'), Buffer.from('design-sync')]
const NL = 0x0a

export interface TranscriptFile {
  file: string
  sessionId: string
  agentId?: string
}

export interface FileScan {
  size: number
  mtimeMs: number
  offset: number // read up to here (the end of a whole line)
  events: DesignEvent[]
}

export interface HistoryCache {
  version: 1
  files: Record<string, FileScan>
}

export const emptyHistoryCache = (): HistoryCache => ({ version: 1, files: {} })

// A project's transcripts in its Claude Code project folders (one per account):
// <session>.jsonl, and each worker's <session>/subagents/agent-<id>.jsonl.
export async function listTranscriptFiles(dirs: string[]): Promise<TranscriptFile[]> {
  const out: TranscriptFile[] = []
  for (const dir of dirs) {
    let names: string[] = []
    try {
      names = await fs.promises.readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const m = /^([A-Za-z0-9_-]+)\.jsonl$/.exec(name)
      if (m) {
        // Older Claude Code versions kept workers next to the sessions.
        const agent = /^agent-(.+)$/.exec(m[1])
        out.push(agent ? { file: path.join(dir, name), sessionId: '', agentId: agent[1] } : { file: path.join(dir, name), sessionId: m[1] })
        continue
      }
      if (name.includes('.')) continue
      const sub = path.join(dir, name, 'subagents')
      let workers: string[] = []
      try {
        workers = await fs.promises.readdir(sub)
      } catch {
        continue
      }
      for (const w of workers) {
        const a = /^agent-([A-Za-z0-9_-]+)\.jsonl$/.exec(w)
        if (a) out.push({ file: path.join(sub, w), sessionId: name, agentId: a[1] })
      }
    }
  }
  return out
}

// The start offsets of the lines in buf[0, end) that contain any of the needles.
function linesWith(buf: Buffer, end: number, needles: Buffer[], seen: Set<number>): number[] {
  const starts: number[] = []
  for (const needle of needles) {
    let at = buf.indexOf(needle, 0)
    while (at !== -1 && at < end) {
      const start = buf.lastIndexOf(NL, at) + 1
      if (!seen.has(start)) {
        seen.add(start)
        starts.push(start)
      }
      const next = buf.indexOf(NL, at)
      if (next === -1 || next >= end) break
      at = buf.indexOf(needle, next + 1)
    }
  }
  return starts.sort((a, b) => a - b)
}

// Read one transcript from where the last scan stopped (from the start if it
// was replaced or shrank). Returns the updated scan; `previous` isn't changed.
export async function scanTranscript(file: string, previous?: FileScan, chunkSize = CHUNK): Promise<FileScan> {
  const stat = await fs.promises.stat(file)
  if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) return previous
  const resume = previous && stat.size >= previous.offset ? previous : undefined
  const parser = newDesignParser(resume ? resume.events.map((e) => ({ ...e })) : [])
  let offset = resume?.offset ?? 0
  const handle = await fs.promises.open(file, 'r')
  try {
    let carry = Buffer.alloc(0)
    let position = offset
    while (position < stat.size) {
      const chunk = Buffer.alloc(Math.min(chunkSize, stat.size - position))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (!bytesRead) break
      position += bytesRead
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead)
      const lastNl = buf.lastIndexOf(NL)
      if (lastNl === -1) {
        carry = buf // one long line still going
        continue
      }
      const end = lastNl + 1
      const seen = new Set<number>()
      const parse = (starts: number[]) => {
        for (const start of starts) {
          const stop = buf.indexOf(NL, start)
          parseDesignLine(parser, buf.toString('utf8', start, stop === -1 || stop >= end ? end : stop))
        }
      }
      // Lines naming the tool or the command, then results for the calls still waiting.
      parse(linesWith(buf, end, PATTERNS, seen))
      if (parser.pending.size) parse(linesWith(buf, end, [...parser.pending.keys()].map((id) => Buffer.from(id)), seen))
      offset += end
      carry = Buffer.from(buf.subarray(end))
    }
  } finally {
    await handle.close()
  }
  return { size: stat.size, mtimeMs: stat.mtimeMs, offset, events: parser.events }
}

// Scan a project's transcripts (updating `cache` in place: entries for other
// projects' files are left alone) and return its sync runs, newest first.
export async function scanDesignHistory(files: TranscriptFile[], cache: HistoryCache): Promise<DesignHistory> {
  const perFile: { meta: TranscriptFile; events: DesignEvent[] }[] = []
  let error: string | undefined
  for (const meta of files) {
    try {
      const scan = await scanTranscript(meta.file, cache.files[meta.file])
      cache.files[meta.file] = scan
      if (scan.events.length) perFile.push({ meta, events: scan.events })
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') delete cache.files[meta.file]
      else error = `Couldn't read ${path.basename(meta.file)}: ${(e as Error).message}`
    }
  }
  const names = new Map<string, string>()
  for (const f of perFile) designProjectNames(f.events, names)
  const runs: DesignSyncRun[] = perFile.flatMap((f) => groupDesignRuns(f.events, { sessionId: f.meta.sessionId, agentId: f.meta.agentId }, names))
  runs.sort((a, b) => b.startedAt - a.startedAt)
  return { runs, files: files.length, ...(error ? { error } : {}) }
}
