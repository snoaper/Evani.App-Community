// Evani.Map's own process (docs/evani-map.md, "How it fits Evani.App"): the one program that opens a project's map.
// Everything that reads files or the database runs here, off the app's own thread, at low priority, in short slices
// (evaniMapIndexCore.ts), and never at app start: evaniMapClientCore.ts starts it on first need and ends it when idle.
// One writer: nothing else opens a map's database.
//
// It takes one JSON line per request on its input ({ id, op, key, … }) and answers one line ({ id, ok, result } or
// { id, ok: false, error }); between requests it may say { event: 'progress' | 'synced' | 'failed', key, … }.
//   open    { key, root, dbFile, git? }   a project's map, made if missing; answers its status
//   sync    { key, wait? }                read what changed; wait: answer when it is done, else at once
//   ask     { key, query, waitMs? }       one question (evaniMapQueryCore.ts); waitMs: wait that long for a first read
//   view    { key }      cluster { key, cluster, limit? } the tab's picture (`id` is the request's own)
//   notes   { key, items }                the Disk Clean Up notes (evaniMapCleanupCore.ts): advice only
//   status  { key }      close { key }    ping
//   peek    { key, root, dbFile, what, … } one look at a saved map without reading the project or keeping it open
//           (evaniMapPeekCore.ts): the all-projects map's summaries, a group's files and questions
// A question is answered between two slices of a running sync, so it never waits for a whole read.
// A watch thread ends the process if it ever holds more memory than `--rss-mb` allows.

import { Worker } from 'node:worker_threads'
import type { MapQuery } from '../shared/evaniMap'
import { cleanupNotes, type CleanupItem } from './evaniMapCleanupCore'
import { openIndexer, type MapIndexer, type SyncResult } from './evaniMapIndexCore'
import { createParsers, type MapParsers } from './evaniMapParseCore'
import { peekMap, type PeekRequest } from './evaniMapPeekCore'
import { createQueries, type MapQueries } from './evaniMapQueryCore'

const rssMb = Number((process.argv.find((a) => a.startsWith('--rss-mb=')) ?? '').slice(9)) || 1536
try {
  new Worker(`const cap = ${rssMb} * 1048576; setInterval(() => { if (process.memoryUsage.rss() > cap) process.kill(process.pid) }, 250)`, { eval: true }).unref()
} catch {
  // no watch thread: the heap cap still holds
}

/** At most this many projects' maps open at once; the one asked longest ago is closed first. */
const MAX_OPEN = 3

interface Open {
  key: string
  root: string
  indexer: MapIndexer
  queries: MapQueries
  used: number
  again: boolean
  syncing: Promise<SyncResult> | null
}
const open = new Map<string, Open>()
let parsers: Promise<MapParsers> | null = null
const send = (o: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(o)}\n`)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const brief = (r: SyncResult): Record<string, unknown> => ({
  rev: r.rev, changed: r.changed, full: r.full, ...(r.why ? { why: r.why } : {}), added: r.added.length, edited: r.edited.length, deleted: r.deleted.length, renamed: r.renamed.length,
  stale: r.stale.length, parsed: r.parsed, resolvedAgain: r.resolvedAgain, moved: r.moved, truncated: r.truncated, ms: r.ms
})

function startSync(p: Open): Promise<SyncResult> {
  if (p.syncing) {
    p.again = true // something changed while it was reading: once more when it is done
    return p.syncing
  }
  let last = 0
  const run = p.indexer.sync({
    onProgress: (done, total) => {
      if (Date.now() - last < 400 && done !== total) return
      last = Date.now()
      send({ event: 'progress', key: p.key, done, total })
    }
  })
  p.syncing = run
  run.then(
    (r) => {
      p.syncing = null
      send({ event: 'synced', key: p.key, ...brief(r), status: p.indexer.status() })
      if (p.again && open.get(p.key) === p) {
        p.again = false
        void startSync(p).catch(() => undefined)
      }
    },
    (e) => {
      p.syncing = null
      p.again = false
      send({ event: 'failed', key: p.key, error: String((e as Error)?.message ?? e).slice(0, 200) })
    }
  )
  return run
}

function closeOne(p: Open): void {
  open.delete(p.key)
  p.indexer.close()
}

interface Request {
  id: number
  op: string
  key?: string
  [k: string]: unknown
}

async function handle(m: Request): Promise<unknown> {
  if (m.op === 'ping') return { pid: process.pid, open: [...open.keys()] }
  const key = String(m.key ?? '')
  if (!key) throw new Error('no project')
  if (m.op === 'open') {
    const had = open.get(key)
    if (had && had.root === String(m.root)) {
      had.used = Date.now()
      return had.indexer.status()
    }
    if (had) closeOne(had)
    parsers ??= createParsers()
    const indexer = await openIndexer({ root: String(m.root), dbFile: String(m.dbFile), parsers: await parsers, ...(m.git === false ? { git: false } : {}), ...(m.throttle === false ? { throttle: false as const } : {}) })
    const p: Open = { key, root: indexer.root, indexer, queries: createQueries(indexer.store, { status: () => indexer.status(), root: indexer.root }), used: Date.now(), again: false, syncing: null }
    open.set(key, p)
    while (open.size > MAX_OPEN) {
      const idle = [...open.values()].filter((x) => x !== p && !x.syncing).sort((a, b) => a.used - b.used)[0]
      if (!idle) break
      closeOne(idle)
    }
    return indexer.status()
  }
  if (m.op === 'peek') {
    // Never opened for keeps: a map already open answers from there, any other is opened, asked and closed.
    const live = open.get(key)
    if (live) live.used = Date.now()
    return peekMap({ ...(m as unknown as PeekRequest), projectId: key }, live ? { queries: live.queries, status: () => live.indexer.status() } : null)
  }
  const p = open.get(key)
  if (!p) throw new Error('not open')
  p.used = Date.now()
  switch (m.op) {
    case 'status':
      return p.indexer.status()
    case 'sync': {
      const run = startSync(p)
      if (!m.wait) {
        run.catch(() => undefined)
        return { started: true }
      }
      return brief(await run)
    }
    case 'ask': {
      const waitMs = Number(m.waitMs) || 0
      if (!p.indexer.status().updatedAt) {
        // Never read: start, and give it the time the caller has.
        const run = startSync(p).catch(() => undefined)
        if (waitMs > 0) await Promise.race([run, sleep(waitMs)])
      }
      return p.queries.ask(m.query as MapQuery)
    }
    case 'view':
      return p.queries.view()
    case 'groups':
      return p.queries.groupsOf(Array.isArray(m.paths) ? (m.paths as unknown[]).slice(0, 200).map(String) : [])
    case 'cluster':
      return p.queries.clusterDetail(Number(m.cluster), typeof m.limit === 'number' ? m.limit : undefined)
    case 'notes':
      return cleanupNotes(p.indexer.store, Array.isArray(m.items) ? (m.items as CleanupItem[]).slice(0, 2000) : [], { root: p.root, status: p.indexer.status() })
    case 'close':
      closeOne(p)
      return { closed: true }
    default:
      throw new Error(`unknown request "${m.op}"`)
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  buffer += chunk
  for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
    const line = buffer.slice(0, nl)
    buffer = buffer.slice(nl + 1)
    if (!line.trim()) continue
    let m: Request
    try {
      m = JSON.parse(line)
    } catch {
      continue
    }
    handle(m).then(
      (result) => send({ id: m.id, ok: true, result: result ?? null }),
      (e) => send({ id: m.id, ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) })
    )
  }
})
process.stdin.on('end', () => {
  for (const p of [...open.values()]) closeOne(p)
  process.exit(0)
})
send({ event: 'ready', pid: process.pid })
