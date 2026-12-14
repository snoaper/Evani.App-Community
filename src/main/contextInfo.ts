// How full each orchestrator's context window is, whether its prompt cache is
// still hot, and compaction (see src/shared/context.ts for the sums).
//
// The numbers come from Claude Code's transcript (each API response's usage
// is written there as it arrives), read incrementally as the file grows. The
// running chat adds what only the SDK knows (chat.ts passes every message
// here): the model's context window (result.modelUsage), Claude Code's own
// breakdown and auto-compact threshold (Query.getContextUsage, the data
// behind /context), and compaction progress. Workers in Threads get the same
// from their own transcripts.

import fs from 'node:fs'
import path from 'node:path'
import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChatStatus, Project } from '../shared/types'
import { AUTO_COMPACT_BUFFER, ContextScanner, contextWindowFor, shortTokens, type ContextBreakdown, type ContextInfo } from '../shared/context'
import { tidyNotice } from '../shared/autoTidy'
import { coldShortenedNotice } from '../shared/coldCompact'
import { getActivity } from './activity'
import { workerFileByIdSoon } from './transcript'
import { transcriptLookupKey } from './workerTranscriptCore'
import { accountOf, projectsDirFor } from './accountDirs'
import { createMissMemory } from './threadContextLookupCore'

const CHUNK = 4 * 1024 * 1024
const FIRST_READ_MAX = 48 * 1024 * 1024 // a bigger transcript is read from this far before its end
const SNAPSHOT_EVERY = 20 * 1000
const SNAPSHOT_TIMEOUT = 15 * 1000
const BACK_OFF = 5 * 60 * 1000 // after Claude Code couldn't answer

// ---- Reading transcripts as they grow ----

interface Scan {
  scanner: ContextScanner
  offset: number
  rest: Buffer // an unfinished last line
  main: boolean
  reading: Promise<void> | null
}

const scans = new Map<string, Scan>()

async function scanFile(file: string, main: boolean): Promise<ContextScanner | null> {
  let size: number
  try {
    size = (await fs.promises.stat(file)).size
  } catch {
    return null
  }
  let scan = scans.get(file)
  if (scan?.reading) {
    // Another refresh is partway through decoding this file. Never reset it
    // using a size read before that refresh completed.
    await scan.reading
    return scan.scanner
  }
  if (!scan || size < scan.offset) {
    // New, or replaced: start over (skipping to near the end of a huge file).
    const offset = size > FIRST_READ_MAX ? size - FIRST_READ_MAX : 0
    scan = { scanner: new ContextScanner(main), offset, rest: Buffer.alloc(0), main, reading: null }
    if (offset) scan.rest = Buffer.from('\u0000') // the first (partial) line is dropped
    scans.set(file, scan)
  }
  const s = scan
  if (size > s.offset && !s.reading) s.reading = readNew(file, s, size).finally(() => (s.reading = null))
  await s.reading
  return s.scanner
}

async function readNew(file: string, scan: Scan, size: number): Promise<void> {
  const fh = await fs.promises.open(file, 'r')
  try {
    const buf = Buffer.alloc(Math.min(CHUNK, size - scan.offset))
    while (scan.offset < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - scan.offset), scan.offset)
      if (!bytesRead) break
      scan.offset += bytesRead
      const data = scan.rest.length ? Buffer.concat([scan.rest, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)
      const end = data.lastIndexOf(10)
      if (end < 0) {
        scan.rest = Buffer.from(data)
        continue
      }
      const lines = data.toString('utf8', 0, end).split('\n')
      if (lines[0]?.startsWith('\u0000')) lines.shift()
      let nextYield = performance.now() + 8
      for (const line of lines) {
        scan.scanner.feed(line.trimEnd())
        if (performance.now() >= nextYield) {
          await new Promise<void>(resolve => setImmediate(resolve))
          nextYield = performance.now() + 8
        }
      }
      scan.rest = Buffer.from(data.subarray(end + 1))
    }
  } finally {
    await fh.close()
  }
}

// In the project's Claude account (see accountDirs.ts).
function projectsDir(project: Project): string {
  return projectsDirFor(accountOf(project))
}

// The conversation's transcript: in the project's folder, or wherever Claude Code put it.
const sessionFiles = new Map<string, string>()
async function sessionFile(project: Project, sessionId: string): Promise<string | null> {
  const dir = projectsDir(project)
  const key = `${accountOf(project)}:${sessionId}` // a conversation moved to another account is read from there
  const known = sessionFiles.get(key)
  const exists = (file: string) => fs.promises.access(file).then(() => true, () => false)
  if (known && await exists(known)) return known
  const direct = path.join(dir, path.resolve(project.path).replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)
  if (await exists(direct)) {
    sessionFiles.set(key, direct)
    return direct
  }
  sessionFiles.delete(key)
  try {
    for (const d of await fs.promises.readdir(dir)) {
      const file = path.join(dir, d, `${sessionId}.jsonl`)
      if (file !== direct && await exists(file)) {
        sessionFiles.set(key, file)
        return file
      }
    }
  } catch {
    // No Claude Code projects folder yet.
  }
  return null
}

// ---- What the running chat knows ----

interface Live {
  model?: string
  window?: number // from result.modelUsage
  snapshot?: { breakdown: ContextBreakdown; window: number; autoCompactAt?: number; autoCompact: boolean }
  compacting?: boolean
  query?: Query | null
  fetching?: boolean
  fetchedAt?: number
}

const live = new Map<string, Live>()
const liveFor = (projectId: string) => live.get(projectId) ?? (live.set(projectId, {}), live.get(projectId)!)

// Ask Claude Code what's in the window ('summary': from the last response's
// usage and local estimates, without extra API calls). At most every 20s.
function refreshSnapshot(projectId: string, force = false): void {
  const l = liveFor(projectId)
  const q = l.query
  if (!q || l.fetching || (!force && Date.now() - (l.fetchedAt ?? 0) < SNAPSHOT_EVERY)) return
  l.fetching = true
  l.fetchedAt = Date.now()
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), SNAPSHOT_TIMEOUT).unref?.())
  Promise.race([q.getContextUsage({ detail: 'summary' }), timeout])
    .then((c) => {
      if (!c) l.fetchedAt = Date.now() + BACK_OFF // timed out: try again later
      if (!c || l.query !== q) return
      const used = c.categories.filter((x) => x.kind === 'used' || (!x.kind && !x.isDeferred && !/free|buffer/i.test(x.name)))
      const conversation = used.filter((x) => /^messages$/i.test(x.name.trim())).reduce((s, x) => s + x.tokens, 0)
      const total = used.reduce((s, x) => s + x.tokens, 0)
      l.snapshot = {
        breakdown: { system: Math.max(0, total - conversation), conversation, total: c.totalTokens || total, at: Date.now() },
        window: c.rawMaxTokens || c.maxTokens,
        autoCompactAt: c.isAutoCompactEnabled ? c.autoCompactThreshold : undefined,
        autoCompact: c.isAutoCompactEnabled
      }
    })
    .catch(() => {
      // An older Claude Code, or it's restarting: the transcript numbers still work.
      l.fetchedAt = Date.now() + BACK_OFF
    })
    .finally(() => (l.fetching = false))
}

// Others that want to know when an orchestrator's conversation was compacted,
// with the sizes before and after (e.g. shrinking before a pause, shrinkControl.ts).
const compactListeners: ((projectId: string, pre: number, post: number | undefined) => void)[] = []
export function onCompacted(listener: (projectId: string, pre: number, post: number | undefined) => void): void {
  compactListeners.push(listener)
}

// Compactions Evani.App started itself to tidy a conversation (autoTidy.ts): their
// notice is the short "Tidied the conversation: 412k → 38k tokens".
const tidying = new Set<string>()
export function expectTidy(projectId: string, on = true): void {
  if (on) tidying.add(projectId)
  else tidying.delete(projectId)
}

// Compactions that run before a message is sent, because the saved context had expired (coldCompact.ts): their
// notice says the message goes now. One that fails leaves the compaction's own "Compacting failed" notice.
const shortening = new Set<string>()
export function expectShortening(projectId: string, on = true): void {
  if (on) shortening.add(projectId)
  else shortening.delete(projectId)
}

export interface ContextNote {
  status?: Partial<ChatStatus>
  notice?: { text: string; tone: 'info' | 'error' }
}

// Every message from a project's orchestrator (chat.ts). Returns a status
// change or a notice for the chat, if any.
export function noteChatMessage(projectId: string, m: SDKMessage, q: Query | null): ContextNote | void {
  const l = liveFor(projectId)
  if (q && l.query !== q) {
    l.query = q
    l.snapshot = undefined
    l.fetchedAt = 0
    l.compacting = false
  }
  if (m.type === 'conversation_reset') {
    l.snapshot = undefined
    l.window = undefined
    return
  }
  if (m.type === 'system') {
    if (m.subtype === 'init') {
      if (l.model !== m.model) l.window = undefined
      l.model = m.model
    } else if (m.subtype === 'status' && m.status === 'compacting') {
      l.compacting = true
      return { status: { compacting: true } }
    } else if (m.subtype === 'status' && m.compact_result) {
      l.compacting = false
      if (m.compact_result === 'failed') {
        tidying.delete(projectId)
        return { status: { compacting: false }, notice: { text: `Compacting failed${m.compact_error ? `: ${m.compact_error}` : '.'}`, tone: 'error' } }
      }
      return { status: { compacting: false } }
    } else if (m.subtype === 'compact_boundary') {
      l.compacting = false
      const { pre_tokens: pre, post_tokens: post, trigger } = m.compact_metadata
      for (const listener of compactListeners) {
        try {
          listener(projectId, pre, post)
        } catch {
          // A listener's problem mustn't break the chat.
        }
      }
      const window = l.window ?? l.snapshot?.window ?? contextWindowFor(l.model ?? '')
      const pct = (n: number) => `${Math.round((n / window) * 100)}%`
      const sizes = post !== undefined ? `${shortTokens(pre)} → ${shortTokens(post)} tokens (${pct(pre)} → ${pct(post)} of ${shortTokens(window)})` : `${shortTokens(pre)} tokens before`
      setTimeout(() => refreshSnapshot(projectId, true), 1500)
      if (shortening.has(projectId)) return { status: { compacting: false }, notice: { text: coldShortenedNotice(pre, post), tone: 'info' } }
      if (tidying.delete(projectId)) return { status: { compacting: false }, notice: { text: tidyNotice(pre, post), tone: 'info' } }
      return {
        status: { compacting: false },
        notice: {
          text: `Conversation compacted${trigger === 'auto' ? ' automatically' : ''}: ${sizes}. The prompt cache starts over, so the next message costs more than usual.`,
          tone: 'info'
        }
      }
    }
    return
  }
  if (m.type === 'result') {
    const usage = m.modelUsage ?? {}
    const model = l.model ?? ''
    const entry =
      usage[model] ??
      Object.entries(usage).find(([k, v]) => k.startsWith(model) || v.canonicalModel === model.replace(/\[1m\]$/i, ''))?.[1]
    if (entry?.contextWindow) l.window = entry.contextWindow
    refreshSnapshot(projectId)
    // Whatever happened (e.g. "nothing to compact"), a finished turn isn't compacting.
    l.compacting = false
    return { status: { compacting: false } }
  }
}

// ---- For the window ----

function withWindow(scan: Omit<ContextInfo, 'window' | 'windowFrom'>, l: Live | undefined): ContextInfo {
  const model = scan.model || l?.model || ''
  const sameModel = !l?.model || !scan.model || l.model.replace(/\[1m\]$/i, '') === scan.model
  const sdkWindow = sameModel ? (l?.window ?? l?.snapshot?.window) : undefined
  const window = sdkWindow || contextWindowFor(l?.model || model)
  const snap = sameModel ? l?.snapshot : undefined
  return {
    ...scan,
    model,
    window,
    windowFrom: sdkWindow ? 'sdk' : 'table',
    autoCompactAt: snap ? snap.autoCompactAt : window - AUTO_COMPACT_BUFFER,
    autoCompactFrom: snap ? 'sdk' : 'estimate',
    autoCompact: snap ? snap.autoCompact : undefined,
    breakdown: snap?.breakdown,
    compacting: !!l?.compacting
  }
}

// Keep-warm pings (keepWarm.ts) refresh the cache without a line in the
// transcript: when the last good one went, for this conversation (0: none).
let pingedAt: ((projectId: string, sessionId: string) => number) | null = null
export function setPingClock(fn: (projectId: string, sessionId: string) => number): void {
  pingedAt = fn
}

// The orchestrator's context and cache (null before its first reply).
// `pings: false`: the cache clock from the transcript alone, without keep-warm pings.
export async function getContextInfo(project: Project, o: { pings?: boolean } = {}): Promise<ContextInfo | null> {
  if (project.chatAccount) return null // Codex reports its live context on ChatStatus, never from a saved Claude session.
  const l = live.get(project.id)
  const file = project.sessionId ? await sessionFile(project, project.sessionId) : null
  const scanner = file ? await scanFile(file, true) : null
  const scan = scanner?.read()
  if (!scan || (!scan.sessionRequests && !l?.compacting)) return null
  // Running but not asked yet (e.g. just picked the conversation up again).
  if (l?.query && !l.snapshot) refreshSnapshot(project.id)
  const pinged = o.pings !== false && project.sessionId && pingedAt ? pingedAt(project.id, project.sessionId) : 0
  return withWindow(pinged > scan!.lastAt && !scan!.compacted ? { ...scan!, lastAt: pinged } : scan!, l)
}

// Workers' context and cache, by agent id (only those with a transcript).
// Found through each helper's run, its own conversation first; one that can't be found isn't searched for
// again for a minute (threadContextLookupCore.ts: the old search of every account's folders, every 15 s).
const lookupMisses = createMissMemory<{ file: string; sessionId: string }>()
export async function getThreadContexts(project: Project, agentIds: string[]): Promise<Record<string, ContextInfo>> {
  const out: Record<string, ContextInfo> = {}
  const runs = new Map(getActivity(project.id).runs.map(run => [run.id, run]))
  for (const id of new Set(agentIds.slice(0, 40))) {
    const key = transcriptLookupKey(project.id, id, runs.get(id), { sessionId: project.sessionId, account: project.accountId })
    const found = await lookupMisses.findSoon(key, () => workerFileByIdSoon(project, id))
    const scanner = found && (await scanFile(found.file, false))
    const scan = scanner?.read()
    if (scan?.sessionRequests) out[id] = withWindow(scan, undefined)
  }
  return out
}
