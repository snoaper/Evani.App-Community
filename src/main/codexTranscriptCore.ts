// A Codex worker's transcript for the transcript viewer. Electron-free (tests load it directly).
//
// A worker on an OpenAI account runs as a Codex agent (`codex exec --json`, workerAccount.ts), in
// the sign-in's own Codex folder (CODEX_HOME). Codex itself keeps the record of every run there:
//   <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<local start time>-<thread id>.jsonl
// one JSON object per line: { timestamp, ordinal, type, payload }. This file
//   - decides which AI a thread runs on (transcriptSourceFor),
//   - finds that run's rollout file read-only (findCodexRollout): by the Codex thread id when this
//     session of Evani.App saw it start, else by the data the thread has saved (its start time,
//     the project folder and its task), because the thread's saved record doesn't hold the id,
//   - and reads the lines into the viewer's own kinds (parseCodexLine), so its Thinking, Tool
//     calls, Workers and Notices filters and its search work as for a Claude transcript.
//
// Codex versions differ a little in what they record (function_call / custom_tool_call /
// local_shell_call, reasoning summaries that are often empty and encrypted): anything not
// understood is skipped, never an error.

import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { requireMissingTranscriptPath } from './workerTranscriptCore'
import type { AgentRun } from '../shared/types'
import type { TranscriptEntry } from '../shared/transcript'

// ---- Which AI a thread runs on ----

export type TranscriptSource = { provider: 'claude' } | { provider: 'codex'; home?: string }

interface AccountLike {
  id: string
  provider?: string
  folder?: string // a ChatGPT sign-in's own Codex folder (CODEX_HOME)
}

// A thread that ran on an OpenAI account (or says it ran on Codex) is a Codex agent's; every other
// thread, and an unknown one, is a Claude Code worker's.
export function transcriptSourceFor(run: Pick<AgentRun, 'account' | 'model'> | undefined, accounts: readonly AccountLike[]): TranscriptSource {
  if (!run) return { provider: 'claude' }
  const account = run.account ? accounts.find((a) => a.id === run.account) : undefined
  if (account?.provider === 'openai') return { provider: 'codex', home: account.folder }
  // The account was removed since: its model label still says it was Codex ("Codex Astra").
  if (/^codex\b/i.test(run.model ?? '')) return { provider: 'codex' }
  return { provider: 'claude' }
}

// What the viewer says when a Codex thread's transcript can't be opened, in plain words (never
// Claude Code's "may have cleaned it up").
export function codexMissingMessage(o: { home?: string; ended: boolean }): string {
  if (!o.home) return 'This worker ran on an OpenAI account that is no longer in Evani.App, so its Codex transcript can’t be found.'
  return o.ended
    ? 'This worker’s Codex transcript wasn’t found. Codex keeps it in its own folder for the OpenAI account the worker ran on, and it may have been cleared, or the worker ended before Codex wrote anything.'
    : 'Codex hasn’t written this worker’s transcript yet. Open it again in a moment.'
}

// ---- Codex thread ids seen in this session of Evani.App (not saved) ----

const threads = new Map<string, string>()

// workerAccount.ts: Codex's `thread.started` event names the run's thread (and so its rollout file).
export function rememberCodexThread(runId: string, threadId: string): void {
  if (!runId || !/^[A-Za-z0-9_-]+$/.test(threadId)) return
  threads.set(runId, threadId)
  while (threads.size > 500) threads.delete(threads.keys().next().value as string)
}

export const codexThreadFor = (runId: string): string | undefined => threads.get(runId)

/** Prove delivery with Codex's persisted receipt, never with matching prose or an arbitrary occurrence of an ID. */
export async function hasCodexDeliveryReceipt(file: string, threadId: string, clientId: string): Promise<boolean> {
  if (!threadId || !clientId) return false
  const stream = fs.createReadStream(file, { signal: AbortSignal.timeout(3000) })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  const quoted = JSON.stringify(clientId)
  try {
    for await (const line of lines) {
      if (!line.includes(quoted)) continue
      try {
        const row = JSON.parse(line)
        const p = row?.payload
        if (row?.type === 'event_msg' && p?.type === 'item_completed' && p.thread_id === threadId
          && p.item?.type === 'UserMessage' && p.item.client_id === clientId) return true
      } catch { /* An incomplete record cannot confirm delivery. */ }
    }
  } catch { /* An unavailable transcript cannot confirm delivery. */ }
  finally { lines.close(); stream.destroy() }
  return false
}

// ---- Finding the file ----

const DAY = 24 * 3600_000
const BEFORE = 30_000 // Codex starts after the run is saved; this much slack for clocks
const AFTER = 10 * 60_000 // ...and within this long
const HEAD = 512 * 1024 // how much of a file's start is read to recognise it

const ROLLOUT = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-([A-Za-z0-9_-]+)\.jsonl$/

// The rollout's name holds its local start time and thread id.
export function parseRolloutName(name: string): { at: number; threadId: string } | null {
  const m = ROLLOUT.exec(name)
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number)
  return { at: new Date(y, mo - 1, d, h, mi, s).getTime(), threadId: m[7] }
}

const two = (n: number) => String(n).padStart(2, '0')

// The Codex folders a run that started at `ms` can be in: its day, and the days around it.
function dayFolders(sessions: string, ms: number): string[] {
  const out: string[] = []
  for (const shift of [0, 1, -1, 2]) {
    const d = new Date(ms + shift * DAY)
    out.push(path.join(sessions, String(d.getFullYear()), two(d.getMonth() + 1), two(d.getDate())))
  }
  return out
}

const sameFolder = (a: string, b: string) => {
  const norm = (p: string) => p.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

function readHead(file: string): string {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    const buffer = Buffer.alloc(HEAD)
    const n = fs.readSync(fd, buffer, 0, HEAD, 0)
    return buffer.toString('utf8', 0, n)
  } catch {
    return ''
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

export interface RolloutQuery {
  home: string // the sign-in's CODEX_HOME
  startedAt: number // when the thread started (ms)
  projectPath: string
  task?: string // the thread's task: its brief to Codex contains "Task: <task>"
  threadId?: string // when known: the file is found by it
}

type RolloutCandidate = { file: string; at: number; threadId: string }
type RolloutMatch = { file: string; gap: number; named: boolean }

function candidate(q: RolloutQuery, f: RolloutCandidate, head: string): RolloutMatch | undefined {
  let cwd = ''
  try {
    cwd = String(JSON.parse(head.slice(0, head.indexOf('\n') >= 0 ? head.indexOf('\n') : undefined))?.payload?.cwd ?? '')
  } catch { /* a cut-short first line has no known folder */ }
  if (cwd && !sameFolder(cwd, q.projectPath)) return
  const escaped = q.task ? JSON.stringify(q.task).slice(1, -1) : ''
  return { file: f.file, gap: Math.abs(f.at - q.startedAt), named: !!escaped && head.includes(`Task: ${escaped}`) }
}

function closestRollout(ours: RolloutMatch[]): string | null {
  // Several agents can start together. Never guess between unnamed candidates.
  const named = ours.filter(o => o.named)
  const pool = named.length ? named : ours.length === 1 ? ours : []
  pool.sort((a, b) => a.gap - b.gap)
  return pool[0]?.file ?? null
}

// Used by startup tidy and delivery checks. Limit file reads to one bounded
// header at a time and never open a file when the thread id is known.
export async function findCodexRolloutSoon(q: RolloutQuery): Promise<string | null> {
  const ours: RolloutMatch[] = []
  for (const dir of dayFolders(path.join(q.home, 'sessions'), q.startedAt)) {
    const names = await fs.promises.readdir(dir).catch((error) => {
      requireMissingTranscriptPath(error)
      return [] as string[]
    })
    for (const name of names) {
      const parsed = parseRolloutName(name)
      if (!parsed) continue
      if (q.threadId) {
        if (parsed.threadId === q.threadId) return path.join(dir, name)
        continue
      }
      if (parsed.at < q.startedAt - BEFORE || parsed.at > q.startedAt + AFTER) continue
      const file = path.join(dir, name)
      let head = ''
      const handle = await fs.promises.open(file, 'r').catch((error) => {
        requireMissingTranscriptPath(error)
        return null
      })
      if (!handle) continue
      try {
        const buffer = Buffer.alloc(HEAD)
        const { bytesRead } = await handle.read(buffer, 0, HEAD, 0)
        head = buffer.toString('utf8', 0, bytesRead)
      } finally { await handle.close() }
      const hit = candidate(q, { file, ...parsed }, head)
      if (hit) ours.push(hit)
    }
  }
  return closestRollout(ours)
}

// The run's rollout file, or null. Read-only: only folder listings and the first part of a few files.
export function findCodexRollout(q: RolloutQuery): string | null {
  const sessions = path.join(q.home, 'sessions')
  const found: { file: string; at: number; threadId: string }[] = []
  for (const dir of dayFolders(sessions, q.startedAt)) {
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const parsed = parseRolloutName(name)
      if (parsed) found.push({ file: path.join(dir, name), ...parsed })
    }
  }
  if (q.threadId) return found.find((f) => f.threadId === q.threadId)?.file ?? null

  const near = found.filter((f) => f.at >= q.startedAt - BEFORE && f.at <= q.startedAt + AFTER)
  const ours: RolloutMatch[] = []
  for (const f of near) {
    const hit = candidate(q, f, readHead(f.file))
    if (hit) ours.push(hit)
  }
  return closestRollout(ours)
}

// ---- Reading a line ----

// What the reader needs of an open transcript (the viewer's transcript in transcript.ts has it all).
export interface CodexSink {
  agentId?: string
  entries: TranscriptEntry[]
  tools: Map<string, number> // call id -> entry index
  seen: Set<string>
  hasUser: boolean
}

type NewEntry = Omit<TranscriptEntry, 'index'>

// Codex records the same public message as an event and a response item. Pair them by
// text across the whole stream (tools may be between them), retaining repeated real messages.
// Entries are replaced on reset, so pairing state resets with them and is garbage collected.
const publicPairs = new WeakMap<TranscriptEntry[], { pairs: Map<string, { event: number[]; response: number[] }>; responses: Map<string, number> }>()
function publicMessage(t: CodexSink, p: any, source: 'event' | 'response', id: string, time: number, changed: Set<number>): void {
  if (p.channel && !['commentary', 'final'].includes(p.channel)) return
  if (p.phase && !['commentary', 'final'].includes(p.phase)) return
  if (p.recipient && p.recipient !== 'all') return
  const content = Array.isArray(p.content) ? p.content.filter((part: any) => typeof part === 'string' || ['output_text', 'text'].includes(part?.type)) : []
  const text = (source === 'event' ? String(p.message ?? '') : textOf(content)).trim()
  if (!text) return
  const phase = p.phase === 'commentary' || p.phase === 'final' ? p.phase : p.channel === 'commentary' || p.channel === 'final' ? p.channel : undefined
  let state = publicPairs.get(t.entries)
  if (!state) publicPairs.set(t.entries, state = { pairs: new Map(), responses: new Map() })
  const { pairs, responses } = state
  const responseId = source === 'response' && typeof p.id === 'string' ? p.id : undefined
  const previous = responseId ? responses.get(responseId) : undefined
  if (previous !== undefined) {
    const entry = t.entries[previous]
    if (entry.text !== text || (phase && entry.phase !== phase)) {
      const oldPair = pairs.get(entry.text)
      const wasPending = oldPair?.response.includes(previous)
      if (oldPair) oldPair.response = oldPair.response.filter((index) => index !== previous)
      entry.text = text
      if (phase) entry.phase = phase
      if (wasPending) {
        let pair = pairs.get(text)
        if (!pair) pairs.set(text, pair = { event: [], response: [] })
        pair.response.push(previous)
      }
      changed.add(previous)
    }
    return
  }
  let pair = pairs.get(text)
  if (!pair) pairs.set(text, pair = { event: [], response: [] })
  const other = source === 'event' ? pair.response : pair.event
  const index = other.shift()
  if (index !== undefined) {
    const entry = t.entries[index]
    if (responseId) responses.set(responseId, index)
    if (phase && entry.phase !== phase) { entry.phase = phase; changed.add(index) }
    return
  }
  const entry = add(t, changed, { kind: 'assistant', id, time, text, ...(phase ? { phase } : {}) })
  pair[source].push(entry.index)
  if (responseId) responses.set(responseId, entry.index)
}

function add(t: CodexSink, changed: Set<number>, entry: NewEntry): TranscriptEntry {
  const e = { ...entry, index: t.entries.length } as TranscriptEntry
  t.entries.push(e)
  changed.add(e.index)
  return e
}

// An error often arrives as an event and again as the turn's end: shown once.
function notice(t: CodexSink, changed: Set<number>, entry: NewEntry): void {
  const last = t.entries[t.entries.length - 1]
  if (last?.kind === 'notice' && last.text === entry.text) return
  add(t, changed, entry)
}

const firstLine = (s: string) => s.split('\n').find((l) => l.trim())?.trim() ?? ''
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((c: any) => (typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n')
}

// Text Codex or its host put in the conversation, which isn't the user's or the model's own words.
function contextLabel(text: string): string | null {
  const x = text.trimStart()
  if (/^#\s*AGENTS\.md instructions/i.test(x)) return 'Project instructions (AGENTS.md) added by Codex'
  if (x.startsWith('<')) {
    const name = x.match(/^<([\w-]+)/)?.[1]
    return name ? `Added to the conversation: <${name}>` : 'Added to the conversation'
  }
  return null
}

export function parseCodexLine(t: CodexSink, line: string, changed: Set<number>): void {
  let o: any
  try {
    o = JSON.parse(line)
  } catch {
    return // a damaged line
  }
  if (!o || typeof o !== 'object') return
  const p = o.payload
  if (!p || typeof p !== 'object') return
  if (o.ordinal !== undefined) {
    const key = `codex-line:${o.timestamp ?? ''}:${o.ordinal}`
    if (t.seen.has(key)) return
    t.seen.add(key)
  }
  const time = Date.parse(o.timestamp) || 0
  const id = `codex:${o.ordinal ?? t.entries.length}`
  if (o.type === 'response_item') return responseItem(t, p, id, time, changed)
  if (o.type === 'event_msg') return eventMessage(t, p, id, time, changed)
  if (o.type === 'compacted') add(t, changed, { kind: 'notice', id, time, text: 'Conversation compacted', tone: 'info' })
}

function responseItem(t: CodexSink, p: any, id: string, time: number, changed: Set<number>): void {
  const type = String(p.type ?? '')
  switch (type) {
    case 'message':
      return message(t, p, id, time, changed)
    case 'reasoning': {
      const parts = [...(Array.isArray(p.summary) ? p.summary : []), ...(Array.isArray(p.content) ? p.content : [])]
      const text = textOf(parts).trim()
      if (text) add(t, changed, { kind: 'thinking', id, time, text })
      return // only encrypted: Codex recorded no summary
    }
    case 'function_call':
    case 'custom_tool_call':
    case 'local_shell_call':
      return toolCall(t, p, type, id, time, changed)
    case 'web_search_call': {
      const query = String(p.action?.query ?? p.query ?? '')
      add(t, changed, { kind: 'tool', id, time, text: '', name: 'web_search', label: query ? `Searched the web: ${clip(query, 100)}` : 'Searched the web', input: JSON.stringify({ query }, null, 2), done: true, output: '' })
      return
    }
    case 'agent_message': {
      // One agent writing to another (Codex's own sub-agents).
      const text = textOf(p.content).trim()
      if (text) add(t, changed, { kind: 'task', id, time, label: `Message from ${p.author || 'an agent'} to ${p.recipient || 'an agent'}`, text })
      return
    }
  }
  if (type.endsWith('_call_output')) return toolResult(t, p, time, changed)
  // A call kind not known here: still shown as a tool call, with what it held.
  if (type.endsWith('_call') && (p.call_id || p.id)) toolCall(t, p, type, id, time, changed)
}

function message(t: CodexSink, p: any, id: string, time: number, changed: Set<number>): void {
  const content = Array.isArray(p.content) ? p.content : []
  const role = String(p.role ?? '')
  if (role === 'assistant') {
    publicMessage(t, p, 'response', id, time, changed)
    return
  }
  if (role !== 'user') {
    // The developer or system instructions Codex was given.
    const text = textOf(content).trim()
    if (text) add(t, changed, { kind: 'context', id, time, text, label: 'Instructions Codex was given' })
    return
  }
  const plain: string[] = []
  const images: string[] = []
  content.forEach((c: any, i: number) => {
    if (c?.type === 'input_image') {
      const url = String(c.image_url ?? '')
      images.push(url.startsWith('data:') ? url.slice(5, url.indexOf(';')) || 'image' : 'image')
      return
    }
    const text = typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : ''
    if (!text.trim()) return
    const label = contextLabel(text)
    if (label) add(t, changed, { kind: 'context', id: `${id}:${i}`, time, text, label })
    else plain.push(text)
  })
  if (!plain.length && !images.length) return
  // A worker's first message is the task the orchestrator gave it.
  const from = t.agentId && !t.hasUser ? 'orchestrator' : undefined
  t.hasUser = true
  add(t, changed, { kind: 'user', id, time, text: plain.join('\n'), images: images.length ? images : undefined, from })
}

// ---- Tool calls ----

export const SHELL = /^(shell|shell_command|exec_command|container\.exec|local_shell|unified_exec|exec|bash|powershell)$/i
const AGENT_TOOLS: Record<string, string> = {
  spawn_agent: 'Started a Codex sub-agent',
  send_input: 'Sent a message to a sub-agent',
  send_message: 'Sent a message to a sub-agent',
  followup_task: 'Sent a follow-up to a sub-agent',
  assign_task: 'Gave a sub-agent a task',
  wait_agent: 'Waited for a sub-agent',
  wait: 'Waited for a sub-agent',
  close_agent: 'Closed a sub-agent',
  resume_agent: 'Resumed a sub-agent',
  list_agents: 'Listed the sub-agents'
}

export function commandText(args: any): string {
  const c = args?.command ?? args?.cmd ?? args?.commands
  if (Array.isArray(c)) {
    // ["powershell.exe", "-Command", "<script>"]: the script is the command.
    const last = c.length > 2 && /^-c(ommand)?$|^-lc$/i.test(String(c[c.length - 2])) ? c[c.length - 1] : c.join(' ')
    return String(last)
  }
  return typeof c === 'string' ? c : ''
}

export function patchFiles(patch: string): string[] {
  const files: string[] = []
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) files.push(m[1].trim())
  return files
}

const baseName = (p: string) => p.split(/[\\/]/).pop() || p

function describe(name: string, args: any, raw: string): string {
  if (SHELL.test(name)) {
    const cmd = firstLine(commandText(args))
    return cmd ? `Ran: ${clip(cmd, 120)}` : 'Ran a command'
  }
  if (name === 'apply_patch') {
    const files = patchFiles(typeof args?.patch === 'string' ? args.patch : typeof args?.input === 'string' ? args.input : raw)
    if (!files.length) return 'Edited files'
    const names = files.slice(0, 3).map(baseName).join(', ')
    return `Edited ${names}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`
  }
  if (name === 'update_plan') return 'Updated its plan'
  if (name === 'view_image') return 'Looked at an image'
  if (AGENT_TOOLS[name]) {
    const what = firstLine(String(args?.message ?? args?.task ?? args?.prompt ?? ''))
    return `${AGENT_TOOLS[name]}${what ? `: ${clip(what, 100)}` : ''}`
  }
  const mcp = name.match(/^mcp__(.+?)__(.+)$/)
  if (mcp) return `Used ${mcp[2]} (${mcp[1]})`
  return `Used ${name}`
}

function toolCall(t: CodexSink, p: any, type: string, id: string, time: number, changed: Set<number>): void {
  const callId = String(p.call_id ?? p.id ?? id)
  if (t.tools.has(callId)) return
  let name = String(p.name ?? (type === 'local_shell_call' ? 'shell' : type.replace(/_call$/, '')) ?? 'tool')
  let args: any
  let raw = ''
  if (type === 'local_shell_call') {
    args = p.action ?? {}
    raw = JSON.stringify(args, null, 2)
  } else if (typeof p.arguments === 'string' || typeof p.input === 'string') {
    raw = String(p.arguments ?? p.input)
    try {
      args = JSON.parse(raw)
    } catch {
      args = type === 'custom_tool_call' ? (name === 'apply_patch' ? { patch: raw } : { input: raw }) : { input: raw }
    }
  } else {
    const { type: _t, id: _i, call_id: _c, status: _s, internal_chat_message_metadata_passthrough: _m, ...rest } = p
    args = rest
  }
  // Sub-agent names carry a prefix in some versions ("multi_agent.spawn_agent").
  name = name.replace(/^multi_agent[./_]/, '')
  const input = args && typeof args === 'object' ? JSON.stringify(args, null, 2) : raw
  const entry: NewEntry = { kind: 'tool', id: callId, time, text: '', name, label: describe(name, args, raw), input, done: false }
  if (name === 'spawn_agent') entry.agentType = String(args?.agent_type ?? args?.role ?? 'agent')
  t.tools.set(callId, add(t, changed, entry).index)
}

// A tool call's output as text, and whether it failed (a non-zero exit code, or success: false).
export function codexOutcome(out: any): { text: string; failed: boolean } {
  let text = typeof out === 'string' ? out : Array.isArray(out) ? textOf(out) : typeof out?.content === 'string' ? out.content : out ? JSON.stringify(out) : ''
  let failed = out?.success === false
  // Older Codex: the output is JSON text, {"output": "...", "metadata": {"exit_code": 0}}.
  if (text.trimStart().startsWith('{')) {
    try {
      const j = JSON.parse(text)
      if (typeof j?.output === 'string') {
        text = j.output
        if (typeof j.metadata?.exit_code === 'number' && j.metadata.exit_code !== 0) failed = true
      }
    } catch {
      // Not JSON after all.
    }
  }
  // Newer Codex: "Exit code: 1\nWall time: ...\nOutput:\n...".
  const exit = text.match(/^\s*Exit code:\s*(-?\d+)/)
  if (exit && Number(exit[1]) !== 0) failed = true
  return { text, failed }
}

function toolResult(t: CodexSink, p: any, time: number, changed: Set<number>): void {
  const i = t.tools.get(String(p.call_id ?? ''))
  if (i === undefined) return // its call isn't in this file
  const e = t.entries[i]
  const { text, failed } = codexOutcome(p.output)
  e.output = text
  e.isError = failed
  e.done = true
  if (time) e.endTime = time
  changed.add(i)
}

// ---- Events ----

function eventMessage(t: CodexSink, p: any, id: string, time: number, changed: Set<number>): void {
  // A public event may precede its response item or be the only saved copy.
  switch (p.type) {
    case 'task_started':
    case 'turn_started':
      publicPairs.get(t.entries)?.pairs.clear()
      return
    case 'agent_message':
      if (typeof p.message === 'string') publicMessage(t, p, 'event', id, time, changed)
      return
    case 'error':
    case 'stream_error':
      if (p.message) notice(t, changed, { kind: 'notice', id, time, text: String(p.message), tone: 'error' })
      return
    case 'warning':
      if (p.message) notice(t, changed, { kind: 'notice', id, time, text: String(p.message), tone: 'info' })
      return
    case 'turn_aborted':
      notice(t, changed, { kind: 'notice', id, time, text: p.reason && p.reason !== 'interrupted' ? `Stopped: ${String(p.reason).replace(/_/g, ' ')}` : 'Interrupted', tone: 'info' })
      return
    case 'context_compacted':
      notice(t, changed, { kind: 'notice', id, time, text: 'Conversation compacted', tone: 'info' })
      return
    case 'task_complete': {
      const message = p.error?.message
      if (message) notice(t, changed, { kind: 'notice', id, time, text: String(message), tone: 'error' })
      return
    }
  }
}
