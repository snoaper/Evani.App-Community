// CEO mode's append-only log (OWN-13): one JSON line per decision, hold or refusal, in <data>/logs/ceo-decisions.jsonl.
// Only the main process writes it; agents never reach Evani.App's data folder (the data guard).

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { CeoLogLine } from '../shared/ceoMode'
import { maskKeyShapes } from '../shared/keyPrint'
import { redactSecrets } from './secretRedact'

const LOG_MAX_BYTES = 5 * 1024 * 1024

export function ceoLogPath(): string {
  return path.join(app.getPath('userData'), 'logs', 'ceo-decisions.jsonl')
}

// One line per decision, hold or refusal; appended, never rewritten (a full log moves aside once). Says whether the line
// was written: CEO mode decides nothing it couldn't log first (review 5 S6), so false leaves the card to the owner.
// Keys are never written down (SAFE-09; the eighth review's SF2): every text of a line has the key vault's own secrets
// and anything shaped like a key or token masked before it is written (and so before "While you were away" shows it).
export function maskedCeoLine(line: CeoLogLine): CeoLogLine {
  const mask = (s: string) => maskKeyShapes(redactSecrets(s))
  const out: Record<string, unknown> = { ...line }
  for (const [k, v] of Object.entries(out)) {
    if (typeof v === 'string') out[k] = mask(v)
    else if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === 'string' ? mask(x) : x))
  }
  return out as unknown as CeoLogLine
}

export function appendCeoLog(line: CeoLogLine): boolean {
  try {
    const file = ceoLogPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`)
    } catch {
      // No log yet.
    }
    fs.appendFileSync(file, `${JSON.stringify(maskedCeoLine(line))}\n`)
    return true
  } catch (e) {
    console.warn(`The CEO log couldn't be written: ${(e as Error).message}`)
    return false
  }
}

const TAIL_BYTES = 512 * 1024

// The log's newest lines, parsed (at most its last 512 KB, the moved-aside log first): read once at the start so CEO
// mode's hourly limits and the money block's refusal count hold across a restart (N1). Unreadable: none.
export function readCeoLogTail(file = ceoLogPathSafe()): unknown[] {
  if (!file) return []
  const out: unknown[] = []
  for (const f of [`${file}.1`, file]) {
    try {
      const size = fs.statSync(f).size
      const start = Math.max(0, size - TAIL_BYTES)
      const fd = fs.openSync(f, 'r')
      try {
        const buf = Buffer.alloc(size - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        const lines = buf.toString('utf8').split('\n')
        if (start > 0) lines.shift() // a cut first line
        for (const l of lines) {
          if (!l.trim()) continue
          try {
            out.push(JSON.parse(l))
          } catch {
            // A torn line.
          }
        }
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      // No log there.
    }
  }
  return out
}

function ceoLogPathSafe(): string | null {
  try {
    return ceoLogPath()
  } catch {
    return null
  }
}

