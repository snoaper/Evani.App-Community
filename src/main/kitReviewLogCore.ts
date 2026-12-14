// The kit review log: one JSON line each time a kit review card is shown to the user or sent
// back to the builder (kitReview.ts), in `logs/kit-review.jsonl` under Evani.App's data folder.
// Agents may read it (the evani_dev_tab_status tool returns the last few lines). A line holds
// only the time, the app, the card's hash, shown or sent_back and the NAMES of the failing
// items: never a card body, the evidence text or the message that went back. No Electron here.

import path from 'node:path'

export type KitLogKind = 'shown' | 'sent_back'

export interface KitLogEntry {
  at: string // ISO time
  app: string
  card: string // the card file's SHA-1 (the same hash kit-reviews.json keeps)
  kind: KitLogKind
  failing: string[] // item names only
}

export const KIT_LOG_FILE = 'kit-review.jsonl'
// <data folder>/logs/kit-review.jsonl
export const kitLogPath = (dataDir: string): string => path.join(dataDir, 'logs', KIT_LOG_FILE)
export const KIT_LOG_MAX_BYTES = 256 * 1024 // above this the file moves to kit-review.1.jsonl (one old copy kept)
const NAME_MAX = 100
const KEEP_FAILING = 30

const clip = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > NAME_MAX ? `${t.slice(0, NAME_MAX - 1)}…` : t
}

// "Done-when 3 FAIL (Rain falls).Evidence…" -> "Done-when 3: Rain falls". Only the name of each
// item survives; the evidence after it is dropped. An unknown shape keeps its first words.
export function failingName(item: string): string {
  const done = /^Done-when (\d+) FAIL \(([^)]*)\)/.exec(item)
  if (done) return clip(`Done-when ${done[1]}: ${done[2]}`)
  const proc = /^Process check "([^"]*)" FAIL/.exec(item)
  if (proc) return clip(`Process check: ${proc[1]}`)
  if (/^The bench fails/.test(item)) {
    const on = /^The bench fails on ([^.]*)\./.exec(item)
    return clip(on ? `Bench: ${on[1]}` : 'Bench')
  }
  if (/^The captures failed/.test(item)) return 'Captures failed'
  if (/^The independent critic/.test(item)) return 'Critic has not passed'
  if (/^The geocheck/.test(item)) return 'Geocheck has untagged issues'
  return clip(item.split(/[.:]/)[0] ?? '')
}

export function kitLogEntry(o: { at: number; app: string; card: string; kind: KitLogKind; failing: string[] }): KitLogEntry {
  return {
    at: new Date(o.at).toISOString(),
    app: clip(o.app),
    card: o.card.replace(/[^0-9a-f]/gi, '').slice(0, 40),
    kind: o.kind,
    failing: o.kind === 'shown' ? [] : o.failing.slice(0, KEEP_FAILING).map(failingName).filter(Boolean)
  }
}

export interface KitLogFs {
  size(file: string): number // 0 when missing
  append(file: string, text: string): void
  rename(from: string, to: string): void
  remove(file: string): void
}

// Appends the line; when the file is over the cap it first becomes the one old copy.
export function appendKitLog(fs: KitLogFs, file: string, entry: KitLogEntry): void {
  if (fs.size(file) > KIT_LOG_MAX_BYTES) {
    const old = file.replace(/\.jsonl$/, '.1.jsonl')
    fs.remove(old)
    fs.rename(file, old)
  }
  fs.append(file, `${JSON.stringify(entry)}\n`)
}

// The newest `n` lines of the log text (oldest first), skipping any line that isn't one of ours.
export function lastKitLog(text: string, n: number): KitLogEntry[] {
  const out: KitLogEntry[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as KitLogEntry
      if (e && typeof e.app === 'string' && (e.kind === 'shown' || e.kind === 'sent_back') && Array.isArray(e.failing)) out.push(e)
    } catch {
      // A torn line: skipped.
    }
  }
  const keep = Math.max(0, Math.min(Math.floor(n), 200))
  return keep ? out.slice(-keep) : []
}
