// Transcripts: the full record of a project's orchestrator conversations and
// their worker agents, read from the JSONL files Claude Code writes under
// ~/.claude/projects/<project folder>/<session id>.jsonl (each worker in
// <session id>/subagents/agent-<agent id>.jsonl). The chat only shows recent
// history; this reads everything, follows the file while it grows, and can
// search it or save it as Markdown or JSONL.
//
// Transcript contents are data: they're parsed and shown, never acted on.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { holdMemory } from './memoryGuardCore'
import chokidar, { type FSWatcher } from 'chokidar'
import { app, dialog, shell, type BrowserWindow, type WebContents } from 'electron'
import type { AgentRun, Project } from '../shared/types'
import type {
  TranscriptEntry,
  TranscriptExportOptions,
  TranscriptInfo,
  TranscriptMatch,
  TranscriptProvider,
  TranscriptRef,
  TranscriptSession,
  TranscriptUpdate,
  TranscriptWorker
} from '../shared/transcript'
import { readableInput } from '../shared/transcript'
import { describeTool, getActivity } from './activity'
import { codexMissingMessage, codexThreadFor, findCodexRollout, findCodexRolloutSoon, parseCodexLine, transcriptSourceFor } from './codexTranscriptCore'
import { codexThreads } from '../shared/codexConversation'
import { handoverLine, handoverWhy, threadOf } from '../shared/threadChain'
import { workerByName, workerLabel } from '../shared/workers'
import { accountOf, knownAccounts, projectSlug, projectsDirFor } from './accountDirs'
import { describeChromeResult, isChromeTool } from '../shared/chrome'
import { isReplyStyleBlock, stripReplyStyle } from '../shared/replyDetail'
import { isGoalNoteBlock, stripGoalNote } from '../shared/projectGoal'
import { isOwnerHeader, stripOwnerHeader } from '../shared/ownerWord'
import { isCheckInMessage } from '../shared/threadCheckIn'
import { plainSystemNote } from '../shared/plainSystemNote'
import { keepFinalReport } from '../shared/finalReport'
import { redactSecrets } from './secretRedact'
import { keepFreshGuessed, threadMediaOf, type ThreadMediaItem } from '../shared/threadMedia'
import { inspectStaticRaster } from '../shared/cloudImages'
import { MAX_INLINE_PICTURE_BYTES } from './threadMediaCore'
import { ownSessionRunOf, requireMissingTranscriptPath, workerTranscriptFile, workerTranscriptFileAsync, type WorkerTranscriptRun } from './workerTranscriptCore'
import { REVIEW_TARGET_HEADING, mediaOfReview, reviewEntryOf } from '../shared/reviewRounds'
import { onReviewRecorded, readReviewRecords } from './reviewRoundsCore'

// A screenshot read back from its transcript line (transcriptImage): the types the window shows inline,
// and the longest line read for it.
const INLINE_PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const MAX_IMAGE_LINE = 48 * 1024 * 1024

// Bytes read (and parsed, without a break) at a time: about 10 ms of parsing, so reading a
// big transcript (a thread review when a project opens) never holds up the app for long.
const CHUNK = 1024 * 1024
const PREVIEW = 300 // characters of a collapsed entry (tool call, thinking...) sent with the list
const MESSAGE_LIMIT = 20000 // characters of a message sent with the list
const MAX_MATCHES = 20000 // entries a search returns at most
const KEEP_CLOSED = 3 // closed transcripts kept in memory so reopening is quick
const ID = /^[A-Za-z0-9_-]+$/
const COLLAPSED = new Set(['tool', 'thinking', 'task', 'context'])

type NewEntry = Omit<TranscriptEntry, 'index'>

interface Transcript {
  key: string
  file: string
  project: Project
  // Whose file it is: Claude Code's, or a Codex agent's rollout (codexTranscriptCore.ts). Unset: Claude.
  provider?: TranscriptProvider
  sessionId: string
  agentId?: string
  agentType?: string
  description?: string // a worker's task
  entries: TranscriptEntry[]
  titles: { custom?: string; ai?: string; prompt?: string }
  hasUser: boolean
  tools: Map<string, number> // tool_use id -> entry index
  seen: Set<string> // line uuids and task reports already read
  // How far the file has been read, and an unfinished last line.
  offset: number
  rest: Buffer
  size: number
  lastModified: number
  reading: Promise<unknown>
  reset: boolean // the file was replaced since the viewer last heard
  // While it's open in the viewer
  ui: WebContents | null
  watcher: FSWatcher | null
  timer: NodeJS.Timeout | null
  closedAt: number
  // Where the line being parsed is in its file, and, for a tool result with pictures in it (a
  // screenshot with no file), where its line is: the picture is read back from there when the
  // thread view shows it (transcriptImage), so no picture data is kept in memory.
  at?: LineAt
  imageLines: Map<number, LineAt>
  // A thread carried on by fresh workers: its earlier workers' entries, read once, and
  // kept so the latest worker's file can be read again from the start (see readMore).
  base?: { entries: TranscriptEntry[]; titles: Transcript['titles']; hasUser: boolean; tools: Map<string, number>; seen: Set<string>; imageLines: Map<number, LineAt> }
}

export interface LineAt {
  file: string
  pos: number
  len: number
}

const transcripts = new Map<string, Transcript>()

// ---- Where Claude Code keeps them ----

// Each Claude account keeps its own (see accountDirs.ts). The project's own
// account comes first; the others are looked in too, so conversations from
// before the project moved to another account can still be read.
function accountsOf(project: Project): string[] {
  const own = accountOf(project)
  return [own, ...knownAccounts().filter((a) => a !== own)]
}

// A project's folder is named after its path, with everything other than
// letters and digits turned into "-" (C:\VibeArea\x -> C--VibeArea-x).
function projectDir(project: Project, account = accountOf(project)): string {
  return path.join(projectsDirFor(account), projectSlug(project.path))
}

export function sessionFile(project: Project, sessionId: string): string | null {
  for (const account of accountsOf(project)) {
    const direct = path.join(projectDir(project, account), `${sessionId}.jsonl`)
    if (fs.existsSync(direct)) return direct
    // Somewhere else, e.g. a very long project path that Claude Code shortened.
    const projectsDir = projectsDirFor(account)
    try {
      for (const dir of fs.readdirSync(projectsDir)) {
        const file = path.join(projectsDir, dir, `${sessionId}.jsonl`)
        if (fs.existsSync(file)) return file
      }
    } catch {
      // No Claude Code projects folder yet.
    }
  }
  return null
}

// A worker's transcript: in the session it ran in if known, then the
// project's current conversation, then any of the project's sessions.
export function agentFile(project: Project, agentId: string, sessionId?: string): { file: string; sessionId: string } | null {
  const name = `agent-${agentId}.jsonl`
  const inSession = (sessionDir: string, session: string) => {
    const file = path.join(sessionDir, 'subagents', name)
    return fs.existsSync(file) ? { file, sessionId: session } : null
  }
  for (const session of [sessionId, project.sessionId]) {
    const main = session && sessionFile(project, session)
    const found = main && inSession(main.slice(0, -'.jsonl'.length), session)
    if (found) return found
  }
  for (const account of accountsOf(project)) {
    const dir = projectDir(project, account)
    let names: string[] = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const n of names) {
      const found = !n.includes('.') && inSession(path.join(dir, n), n)
      if (found) return found
    }
    // Older Claude Code versions kept workers next to the sessions.
    const old = path.join(dir, name)
    if (fs.existsSync(old)) return { file: old, sessionId: '' }
  }
  return null
}

// Stage 5 S3 (activity.ts confirmTicket; index.ts hands it over at start-up): the start of an Agent helper's
// transcript, where its first message (its brief, with Evani.App's start ticket) is. Only the first 256 KB is read.
const TICKET_READ_BYTES = 256 * 1024
export function agentFirstText(project: Project, runId: string): string | null {
  const found = agentFile(project, runId)
  if (!found) return null
  const fd = fs.openSync(found.file, 'r')
  try {
    const buf = Buffer.alloc(TICKET_READ_BYTES)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, n).toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

// A worker's own transcript, whichever kind it is: an own-session worker's <workerSessionId>.jsonl
// (workerTranscriptCore.ts), else its sub-agent file (agentFile).
export function runTranscriptFile(project: Project, run: WorkerTranscriptRun): { file: string; sessionId: string } | null {
  return workerTranscriptFile(run, {
    projectAccount: accountOf(project),
    sessionPath: (account, sessionId) => path.join(projectDir(project, account), `${sessionId}.jsonl`),
    exists: (file) => fs.existsSync(file),
    sessionAnywhere: (sessionId) => sessionFile(project, sessionId),
    agentFile: (agentId, sessionId) => agentFile(project, agentId, sessionId)
  })
}

// A worker's transcript by its id, for callers that read or check the worker's own file: through its run in the
// project's activity (its own conversation first, one file check), else the sub-agent search (agentFile). agentFile
// alone never finds a helper that runs in a conversation of its own, and searched every account's conversation
// folders each time it missed (disk-load investigation 2026-11-08, threadContextLookupCore.ts). Not for resuming a
// sub-agent inside the orchestrator's conversation (workerResume.ts, threadDirect.ts) or for clean-ups that move
// transcripts (stopWork.ts): those keep agentFile's meaning.
export function workerFileById(project: Project, agentId: string, sessionId?: string): { file: string; sessionId: string } | null {
  let run: AgentRun | undefined
  try {
    run = getActivity(project.id).runs.find((r) => r.id === agentId)
  } catch {
    run = undefined
  }
  return run ? runTranscriptFile(project, sessionId ? { ...run, sessionId } : run) : agentFile(project, agentId, sessionId)
}

// ---- The same looks without blocking the main thread ----
// The delivery check (queueControl.ts) asks for a worker's transcript every few seconds while a message is on its way.
// The blocking look above lists every session folder of every account each time it misses (a Codex worker, or a
// helper whose file isn't written yet, always misses): with Defender and the search indexer busy on the disk that froze
// Evani.App for 14 s on 9 Dec 2026 (health.log stall stack: checkDelivered > workerFileById > agentFile). These give
// the same answer in the same order, with every file call async; queueControl.ts keeps the answers (lookupCacheCore.ts).

const existsSoon = (file: string, strict = false): Promise<boolean> => fs.promises.access(file).then(() => true, (error) => {
  if (strict) requireMissingTranscriptPath(error)
  return false
})

// The first of `files` (in order) that is there; checked a few at a time.
async function firstThere(files: string[], strict: boolean, each = 16): Promise<string | null> {
  for (let i = 0; i < files.length; i += each) {
    const part = files.slice(i, i + each)
    const there = await Promise.all(part.map(file => existsSoon(file, strict)))
    const at = there.indexOf(true)
    if (at >= 0) return part[at]
  }
  return null
}

export async function sessionFileSoon(project: Project, sessionId: string, strict = false): Promise<string | null> {
  for (const account of accountsOf(project)) {
    const direct = path.join(projectDir(project, account), `${sessionId}.jsonl`)
    if (await existsSoon(direct, strict)) return direct
    const projectsDir = projectsDirFor(account)
    let dirs: string[]
    try {
      dirs = await fs.promises.readdir(projectsDir)
    } catch (error) {
      if (strict) requireMissingTranscriptPath(error)
      continue // No Claude Code projects folder yet.
    }
    const found = await firstThere(dirs.map((dir) => path.join(projectsDir, dir, `${sessionId}.jsonl`)), strict)
    if (found) return found
  }
  return null
}

export async function agentFileSoon(project: Project, agentId: string, sessionId?: string, strict = false): Promise<{ file: string; sessionId: string } | null> {
  const name = `agent-${agentId}.jsonl`
  for (const session of [sessionId, project.sessionId]) {
    if (!session) continue
    const main = await sessionFileSoon(project, session, strict)
    if (!main) continue
    const file = path.join(main.slice(0, -'.jsonl'.length), 'subagents', name)
    if (await existsSoon(file, strict)) return { file, sessionId: session }
  }
  for (const account of accountsOf(project)) {
    const dir = projectDir(project, account)
    let names: string[]
    try {
      names = await fs.promises.readdir(dir)
    } catch (error) {
      if (strict) requireMissingTranscriptPath(error)
      continue
    }
    const sessions = names.filter((n) => !n.includes('.'))
    const found = await firstThere(sessions.map((n) => path.join(dir, n, 'subagents', name)), strict)
    if (found) return { file: found, sessionId: path.basename(path.dirname(path.dirname(found))) }
    const old = path.join(dir, name)
    if (await existsSoon(old, strict)) return { file: old, sessionId: '' }
  }
  return null
}

export async function workerFileByIdSoon(project: Project, agentId: string, sessionId?: string): Promise<{ file: string; sessionId: string } | null> {
  let run: AgentRun | undefined
  try {
    run = getActivity(project.id).runs.find((r) => r.id === agentId)
  } catch {
    run = undefined
  }
  if (!run) return agentFileSoon(project, agentId, sessionId)
  return runTranscriptFileSoon(project, sessionId ? { ...run, sessionId } : run)
}

export function runTranscriptFileSoon(project: Project, run: WorkerTranscriptRun, strict = false): Promise<{ file: string; sessionId: string } | null> {
  return workerTranscriptFileAsync(run, {
    projectAccount: accountOf(project),
    sessionPath: (account, id) => path.join(projectDir(project, account), `${id}.jsonl`),
    exists: (file) => existsSoon(file, strict),
    sessionAnywhere: (id) => sessionFileSoon(project, id, strict),
    agentFile: (id, session) => agentFileSoon(project, id, session, strict)
  })
}

// A worker's own session record for reading what it did (the Evani.commons review signer, commons.ts): Claude Code's
// file, or for a worker run by Codex on an OpenAI sign-in, Codex's own rollout in that sign-in's folder, with the model
// label Evani.App started it as. null: not found.
export async function workerSessionRecord(project: Project, runId: string): Promise<{ file: string; provider: 'claude' | 'codex'; startedAs?: string } | null> {
  let run: AgentRun | undefined
  try {
    run = getActivity(project.id).runs.find((r) => r.id === runId)
  } catch {
    run = undefined
  }
  // (loaded only here, as in loadTranscript: provider accounts need Electron's key store)
  const source = transcriptSourceFor(run, (await import('./providerAccounts')).listProviderAccounts())
  if (run && source.provider === 'codex') {
    const file = source.home ? findCodexRollout({ home: source.home, startedAt: run.startedAt, projectPath: project.path, task: run.task, threadId: run.codexThreadId ?? codexThreadFor(run.id) }) : null
    return file ? { file, provider: 'codex', ...(run.model ? { startedAs: run.model } : {}) } : null
  }
  const f = workerFileById(project, runId)
  return f ? { file: f.file, provider: 'claude' } : null
}

function readMeta(file: string): { agentType?: string; description?: string } {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

// The same without waiting on the disk (many small files in a row: a session's workers).
async function readMetaSoon(file: string): Promise<{ agentType?: string; description?: string }> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch {
    return {}
  }
}

// ---- Reading a transcript ----

const kb = (base64Length: number) => `${Math.max(1, Math.round((base64Length * 3) / 4 / 1024))} KB`

function imageNote(block: any): string {
  const source = block?.source ?? {}
  const type = source.media_type || 'image'
  return typeof source.data === 'string' ? `${type}, ${kb(source.data.length)}` : type
}

// A tool result (or other content) as text, with images as placeholders.
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content, null, 2)
  return content
    .map((b: any) => (b?.type === 'text' ? String(b.text ?? '') : b?.type === 'image' ? `[image: ${imageNote(b)}]` : `[${b?.type ?? 'content'}]`))
    .join('\n')
}

// Replace base64 image data (and data: image URLs) anywhere inside a value.
function stripImages(value: any): any {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = stripImages(value[i])
  } else if (value && typeof value === 'object') {
    if (value.type === 'base64' && typeof value.data === 'string') value.data = `[image data removed: ${kb(value.data.length)}]`
    for (const key of Object.keys(value)) {
      const v = value[key]
      if (typeof v === 'string' && ((key === 'base64' && v.length > 64) || (v.startsWith('data:image/') && v.length > 256))) {
        value[key] = `[image data removed: ${kb(v.length)}]`
      } else if (v && typeof v === 'object') stripImages(v)
    }
  }
  return value
}

const tag = (text: string, name: string) => text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim()

function add(t: Transcript, changed: Set<number>, entry: NewEntry): TranscriptEntry {
  const e = { ...entry, index: t.entries.length } as TranscriptEntry
  t.entries.push(e)
  changed.add(e.index)
  return e
}

function parseLine(t: Transcript, line: string, changed: Set<number>): void {
  if (t.provider === 'codex') return parseCodexLine(t, line, changed)
  let o: any
  try {
    o = JSON.parse(line)
  } catch {
    return // a damaged line
  }
  if (!o || typeof o !== 'object') return
  if (typeof o.uuid === 'string') {
    if (t.seen.has(o.uuid)) return
    t.seen.add(o.uuid)
  }
  if (!t.sessionId && typeof o.sessionId === 'string') t.sessionId = o.sessionId
  // Older Claude Code versions wrote workers' lines into their parent's file;
  // those belong to the worker's own transcript.
  if (o.isSidechain && !t.agentId) return
  const time = Date.parse(o.timestamp) || 0
  switch (o.type) {
    case 'custom-title':
      if (o.customTitle) t.titles.custom = String(o.customTitle)
      return
    case 'ai-title':
      if (o.aiTitle) t.titles.ai = String(o.aiTitle)
      return
    case 'summary':
      if (o.summary && !t.titles.ai) t.titles.ai = String(o.summary)
      return
    case 'assistant':
      return assistantLine(t, o, time, changed)
    case 'user':
      return userLine(t, o, time, changed)
    case 'system':
      return systemLine(t, o, time, changed)
    case 'attachment':
      return attachmentLine(t, o, time, changed)
  }
}

function assistantLine(t: Transcript, o: any, time: number, changed: Set<number>): void {
  const content = o.message?.content
  if (!Array.isArray(content)) return
  const cwd = lineCwd(t, o)
  content.forEach((block: any, i: number) => {
    const id = `${o.uuid ?? t.entries.length}:${i}`
    if (block?.type === 'text' && String(block.text ?? '').trim()) {
      if (o.isApiErrorMessage) add(t, changed, { kind: 'notice', id, time, text: block.text, tone: 'error' })
      else add(t, changed, { kind: 'assistant', id, time, text: block.text, ...(cwd ? { cwd } : {}) })
    } else if (block?.type === 'thinking' && String(block.thinking ?? '').trim()) {
      add(t, changed, { kind: 'thinking', id, time, text: block.thinking })
    } else if (block?.type === 'tool_use' && block.id) {
      toolUse(t, block, time, changed, cwd)
    }
  })
}

// The folder the agent was working in when it wrote this line (Claude Code records it on each line), only when it isn't
// the project folder itself: the names it printed relative to it are found there (threadMedia.ts workingDirOf).
function lineCwd(t: Transcript, o: any): string | undefined {
  const cwd = typeof o?.cwd === 'string' ? o.cwd : ''
  if (!cwd || cwd.length > 500 || !/^[A-Za-z]:[\\/]/.test(cwd)) return undefined
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(cwd) === norm(t.project.path ?? '') ? undefined : cwd
}

function toolUse(t: Transcript, block: any, time: number, changed: Set<number>, cwd?: string): void {
  if (t.tools.has(block.id)) return
  const input = block.input ?? {}
  let json = JSON.stringify(input, null, 2) ?? ''
  if (json.length > 10000 && /"base64"|data:image\//.test(json)) json = JSON.stringify(stripImages(JSON.parse(json)), null, 2)
  const entry: NewEntry = {
    kind: 'tool',
    id: String(block.id),
    time,
    text: '',
    name: String(block.name ?? 'tool'),
    label: describeTool({ tool_name: block.name, tool_input: input }),
    input: json,
    done: false,
    ...(cwd ? { cwd } : {})
  }
  if (block.name === 'Agent' || block.name === 'Task') {
    entry.agentType = String(input.subagent_type || 'agent')
    entry.label = `Started ${entry.agentType}: ${input.description || 'a task'}`
  } else if (block.name === 'SendMessage' && ID.test(String(input.to ?? ''))) {
    entry.agentId = String(input.to)
    entry.label = `Sent a message to a worker${input.summary ? `: ${input.summary}` : ''}`
  }
  t.tools.set(block.id, add(t, changed, entry).index)
}

function toolResult(t: Transcript, o: any, block: any, time: number, changed: Set<number>): void {
  const i = t.tools.get(block.tool_use_id)
  if (i === undefined) return // its call isn't in this file
  const e = t.entries[i]
  e.output = contentText(block.content)
  // Chrome calls get a better line once their result is in, e.g. "Read console (3 errors)".
  if (isChromeTool(e.name)) {
    let input: unknown
    try {
      input = JSON.parse(e.input ?? '')
    } catch {
      // Describe it without its input.
    }
    e.label = describeChromeResult(e.name, input, block.content, e.label ?? '') ?? e.label
  }
  e.isError = !!block.is_error
  e.done = true
  if (time) e.endTime = time
  // Pictures that came back with no file (a screenshot tool's result): remembered by where the line is.
  const pictures = Array.isArray(block.content) ? block.content.filter((b: any) => b?.type === 'image' && typeof b.source?.data === 'string').length : 0
  if (pictures && t.at) {
    e.inlineImages = pictures
    t.imageLines.set(i, t.at)
  }
  const result = o.toolUseResult
  if ((e.name === 'Agent' || e.name === 'Task') && result && typeof result === 'object') {
    if (typeof result.agentId === 'string' && ID.test(result.agentId)) e.agentId = result.agentId
    if (result.agentType) e.agentType = String(result.agentType)
    if (result.status) e.status = String(result.status)
  }
  changed.add(i)
}

function userLine(t: Transcript, o: any, time: number, changed: Set<number>): void {
  const content = o.message?.content
  const id = String(o.uuid ?? `user-${t.entries.length}`)
  if (o.isCompactSummary) {
    const text = contentText(content)
    add(t, changed, { kind: 'context', id, time, text, label: 'Summary of the earlier conversation (written when it was compacted)' })
    return
  }
  if (typeof content === 'string') return userText(t, o, id, content, [], time, changed)
  if (!Array.isArray(content)) return
  const plain: string[] = []
  const images: string[] = []
  content.forEach((block: any, i: number) => {
    if (block?.type === 'tool_result') toolResult(t, o, block, time, changed)
    else if (block?.type === 'image') images.push(imageNote(block))
    else if (block?.type === 'text' && typeof block.text === 'string') {
      // Evani.App's reply-style note (replyDetail.ts) and project goal note (projectGoal.ts) aren't shown.
      if (isReplyStyleBlock(block.text) || isGoalNoteBlock(block.text) || isOwnerHeader(block.text)) return
      // Wrapped text (reminders, notifications) is shown on its own.
      if (block.text.trimStart().startsWith('<')) userText(t, o, `${id}:${i}`, block.text, [], time, changed)
      else plain.push(block.text)
    }
  })
  if (plain.length || images.length) userText(t, o, id, plain.join('\n'), images, time, changed)
}

function userText(t: Transcript, o: any, id: string, text: string, images: string[], time: number, changed: Set<number>): void {
  // The owner-message header (src/shared/ownerWord.ts) is for the agent: the thread shows just the words.
  text = stripOwnerHeader(text)
  const trimmed = text.trim()
  if (!trimmed && !images.length) return
  if (isCheckInMessage(trimmed)) return // the thread magnifier's silent check-in (src/shared/threadCheckIn.ts)
  if (trimmed.startsWith('<task-notification>')) return taskReport(t, id, trimmed, time, changed)
  if (trimmed.startsWith('<command-name>')) {
    const command = [tag(trimmed, 'command-name'), tag(trimmed, 'command-args')].filter(Boolean).join(' ')
    add(t, changed, { kind: 'user', id, time, text: command || trimmed, from: 'command' })
    return
  }
  if (trimmed.startsWith('<local-command-stdout>') || trimmed.startsWith('<local-command-stderr>')) {
    const error = trimmed.startsWith('<local-command-stderr>')
    const out = tag(trimmed, error ? 'local-command-stderr' : 'local-command-stdout')
    if (out) add(t, changed, { kind: 'notice', id, time, text: out, tone: error ? 'error' : 'info' })
    return
  }
  if (trimmed.startsWith('<local-command-caveat>')) return
  if (/^\[Request interrupted by user[^\]]*\]$/.test(trimmed)) {
    add(t, changed, { kind: 'notice', id, time, text: 'Interrupted', tone: 'info' })
    return
  }
  if (trimmed.startsWith('<') || o.isMeta) {
    // A relayed first prompt names the conversation, as in the conversation list.
    if (!t.titles.prompt && !o.isMeta) t.titles.prompt = promptTitle(trimmed)
    const name = trimmed.match(/^<([\w-]+)/)?.[1]
    add(t, changed, {
      kind: 'context',
      id,
      time,
      text,
      images: images.length ? images : undefined,
      label: name ? `Added to the conversation: <${name}>` : 'Added to the conversation'
    })
    return
  }
  // A worker's first message is the task the orchestrator gave it.
  const from = t.agentId && !t.hasUser ? 'orchestrator' : undefined
  t.hasUser = true
  if (!t.titles.prompt) t.titles.prompt = trimmed.split('\n')[0].slice(0, 120)
  add(t, changed, { kind: 'user', id, time, text, images: images.length ? images : undefined, from })
}

// A background worker (or command) reporting back.
function taskReport(t: Transcript, id: string, text: string, time: number, changed: Set<number>): void {
  if (t.seen.has(text)) return
  t.seen.add(text)
  const taskId = tag(text, 'task-id')
  const status = tag(text, 'status')
  const toolIndex = t.tools.get(tag(text, 'tool-use-id') ?? '')
  const call = toolIndex === undefined ? undefined : t.entries[toolIndex]
  const worker = call?.name === 'Agent' || call?.name === 'Task'
  if (call && worker && status) {
    call.status = status
    changed.add(call.index)
  }
  // A background command's end: until then it may still be changing files (Visual review's own changes, qqOwnChangesCore.ts).
  if (call && !worker && status && status !== 'running') call.reportedAt = time || call.reportedAt
  add(t, changed, {
    kind: 'task',
    id,
    time,
    label: tag(text, 'summary') || (worker ? 'A worker reported back' : 'A background task finished'),
    text: tag(text, 'result') ?? '',
    status,
    agentId: worker && taskId && ID.test(taskId) ? taskId : undefined,
    agentType: worker ? call?.agentType : undefined
  })
}

function systemLine(t: Transcript, o: any, time: number, changed: Set<number>): void {
  const id = String(o.uuid ?? `system-${t.entries.length}`)
  if (o.subtype === 'compact_boundary') {
    const m = o.compactMetadata ?? {}
    const before = m.preTokens ? ` (${Math.round(m.preTokens / 1000)}k tokens before)` : ''
    add(t, changed, { kind: 'notice', id, time, text: `Conversation compacted${m.trigger === 'auto' ? ' automatically' : ''}${before}`, tone: 'info' })
  } else if (o.subtype === 'api_error') {
    const error = o.error?.formatted || o.error?.message || 'API error'
    const retry = o.retryAttempt ? ` (retry ${o.retryAttempt} of ${o.maxRetries ?? '?'})` : ''
    add(t, changed, { kind: 'notice', id, time, text: `${error}${retry}`, tone: 'error' })
  } else if (typeof o.content === 'string' && o.content.trim() && o.subtype !== 'stop_hook_summary') {
    // No "turn it off in /config" or settings.json instructions: Evani.App has neither (shared/plainSystemNote.ts).
    const text = plainSystemNote(o.content.replace(/<[^>]+>/g, '').trim())
    if (text) add(t, changed, { kind: 'notice', id, time, text, tone: o.level === 'error' ? 'error' : 'info' })
  }
}

// Messages that arrive while Claude is working: yours, the orchestrator's (in
// a worker's transcript) and background task reports.
function attachmentLine(t: Transcript, o: any, time: number, changed: Set<number>): void {
  const a = o.attachment
  if (a?.type !== 'queued_command') return
  const id = String(o.uuid ?? `queued-${t.entries.length}`)
  const prompt = stripGoalNote(stripReplyStyle(contentText(a.prompt)))
  if (!prompt.trim()) return
  if (a.commandMode === 'task-notification' || prompt.trimStart().startsWith('<task-notification>')) {
    return taskReport(t, id, prompt.trim(), time, changed)
  }
  if (a.origin?.kind === 'coordinator') add(t, changed, { kind: 'user', id, time, text: prompt, from: 'orchestrator' })
  else if (a.commandMode === 'prompt' || a.origin?.kind === 'human') add(t, changed, { kind: 'user', id, time, text: prompt, from: 'queued' })
  else add(t, changed, { kind: 'context', id, time, text: prompt, label: 'Added to the conversation' })
}

// Read whatever has been written since last time. Returns the entries that
// are new or changed (a tool call changes when its result arrives).
async function readMore(t: Transcript): Promise<Set<number>> {
  const changed = new Set<number>()
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(t.file, 'r')
  } catch {
    return changed // not written yet
  }
  try {
    const stat = await handle.stat()
    if (stat.size < t.offset) {
      // Replaced or cut short: start again (after the earlier workers', for a thread carried on).
      const b = t.base
      Object.assign(t, {
        entries: b ? [...b.entries] : [],
        titles: b ? { ...b.titles } : {},
        hasUser: b?.hasUser ?? false,
        tools: new Map(b?.tools),
        seen: new Set(b?.seen),
        imageLines: new Map(b?.imageLines),
        offset: 0,
        rest: Buffer.alloc(0),
        reset: true
      })
    }
    const chunk = Buffer.allocUnsafe(CHUNK)
    while (t.offset < stat.size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(CHUNK, stat.size - t.offset), t.offset)
      if (!bytesRead) break
      t.offset += bytesRead
      const data = t.rest.length ? Buffer.concat([t.rest, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead)
      const dataAt = t.offset - data.length // where `data` starts in the file
      let start = 0
      for (let nl = data.indexOf(10, start); nl >= 0; nl = data.indexOf(10, start)) {
        if (nl > start) {
          const line = data.toString('utf8', start, nl)
          t.at = { file: t.file, pos: dataAt + start, len: nl - start }
          if (line.trim()) parseLine(t, line, changed)
        }
        start = nl + 1
      }
      t.at = undefined
      t.rest = Buffer.from(data.subarray(start)) // a copy: `chunk` is reused
    }
    t.size = stat.size
    t.lastModified = stat.mtimeMs
  } finally {
    await handle.close()
  }
  return changed
}

// One read at a time per transcript. A worker's Visual review steps (kept by Evani.App beside its transcript:
// reviewRoundsCore.ts) come after what its file added, each once; the thread view places them by their time.
function update(t: Transcript): Promise<Set<number>> {
  const next = t.reading.then(async () => {
    const changed = await readMore(t)
    await readReviews(t, changed).catch(() => undefined)
    return changed
  })
  t.reading = next.catch(() => undefined)
  return next
}

// The helpers whose Visual review steps this worker's transcript shows: every worker of its thread.
function reviewRunsOf(t: Transcript): string[] {
  if (!t.agentId) return []
  try {
    const group = threadOf(getActivity(t.project.id).runs, t.agentId)
    if (group?.segments.length) return group.segments.map((s) => s.id)
  } catch {
    // Its own only.
  }
  return [t.agentId]
}

async function readReviews(t: Transcript, changed: Set<number>): Promise<void> {
  for (const run of reviewRunsOf(t)) {
    for (const rec of await readReviewRecords(t.project.id, run)) {
      const id = `review:${run}:${rec.id}`
      if (t.seen.has(id)) continue
      t.seen.add(id)
      add(t, changed, reviewEntryOf(rec))
    }
  }
}

// `meta`: read a worker's type and task (its .meta.json) now; a one-off scan doesn't need them.
function newTranscript(file: string, project: Project, sessionId: string, agentId?: string, meta = true): Transcript {
  const t: Transcript = {
    key: path.resolve(file),
    file,
    project,
    sessionId,
    agentId,
    entries: [],
    titles: {},
    hasUser: false,
    tools: new Map(),
    seen: new Set(),
    imageLines: new Map(),
    offset: 0,
    rest: Buffer.alloc(0),
    size: 0,
    lastModified: 0,
    reading: Promise.resolve(),
    reset: false,
    ui: null,
    watcher: null,
    timer: null,
    closedAt: 0
  }
  if (agentId && meta) {
    const found = readMeta(file.replace(/\.jsonl$/, '.meta.json'))
    t.agentType = found.agentType
    t.description = found.description
  }
  return t
}

function titleOf(t: Transcript): string {
  if (t.agentId) return t.description || t.titles.prompt || 'Worker'
  return t.titles.custom || t.titles.ai || t.titles.prompt || 'Conversation'
}

// A worker's entry's pictures, videos and links (src/shared/threadMedia.ts), worked out from the whole
// entry once per change of it (a tool call changes when its result arrives). Workers only: the
// thread view shows them; an orchestrator session's long transcript isn't scanned for them.
const mediaCache = new WeakMap<TranscriptEntry, { sig: string; media: ThreadMediaItem[] }>()

// When a file last changed (the later of its write and its creation), ms; null: no such file.
function fileChangedAt(p: string): number | null {
  try {
    const s = fs.statSync(p)
    return Math.max(s.mtimeMs, s.birthtimeMs || 0)
  } catch {
    return null
  }
}
// A helper's start: its transcript's first timed entry (each helper of a handed-over or carried-on thread has its own).
const startOfTranscript = (t: Transcript): number => t.entries.find((e) => e.time > 0)?.time ?? 0
// A tool entry's media without the old files its output merely listed (threadMedia.ts keepFreshGuessed).
export function mediaMadeByHelper(items: ThreadMediaItem[], e: TranscriptEntry, startedAt: number, modifiedAt: (p: string) => number | null = fileChangedAt): ThreadMediaItem[] {
  return e.kind === 'tool' ? keepFreshGuessed(items, startedAt, modifiedAt) : items
}
function mediaOf(t: Transcript, e: TranscriptEntry): ThreadMediaItem[] | undefined {
  // A Visual review step: the exact pictures its reviewer was given (src/shared/reviewRounds.ts).
  if (t.agentId && e.kind === 'review') {
    const media = mediaOfReview(e)
    return media.length ? media : undefined
  }
  if (!t.agentId || !['tool', 'assistant', 'user'].includes(e.kind)) return undefined
  const sig = `${e.text.length}|${e.input?.length}|${e.output?.length}|${e.done}|${e.isError}|${e.inlineImages}|${t.project.path}`
  let known = mediaCache.get(e)
  if (known?.sig !== sig) {
    let media: ThreadMediaItem[] = []
    try {
      media = mediaMadeByHelper(threadMediaOf(e, t.project.path), e, startOfTranscript(t))
    } catch {
      // Shown without them.
    }
    known = { sig, media }
    mediaCache.set(e, known)
  }
  return known.media.length ? known.media : undefined
}

// An entry as sent with the list: long fields shortened.
function row(e: TranscriptEntry, t?: Transcript): TranscriptEntry {
  const { input, output, ...rest } = e
  const limit = COLLAPSED.has(e.kind) ? PREVIEW : MESSAGE_LIMIT
  const cut = e.text.length > limit
  const media = t ? mediaOf(t, e) : undefined
  return {
    ...rest,
    ...(media ? { media } : {}),
    text: cut ? e.text.slice(0, limit) : e.text,
    partial: cut || input !== undefined || output !== undefined,
    textLength: e.text.length,
    inputLength: input?.length,
    outputLength: output?.length
  }
}

// ---- Opening, following and closing ----

const transcriptKey = (file: string, reader?: TranscriptRef['reader']) => `${path.resolve(file)}${reader && /^worker-chat(?:-[A-Za-z0-9_-]{1,80})?$/.test(reader) ? `|${reader}` : ''}`

async function load(project: Project, ref: TranscriptRef): Promise<Transcript> {
  for (const id of [ref.sessionId, ref.agentId]) if (id !== undefined && !ID.test(id)) throw new Error('Not a transcript id.')
  const codex = !ref.agentId && project.chatAccount ? codexThreads(project).find(t => ref.sessionId ? t.id === ref.sessionId : t.current) : undefined
  if (!ref.agentId && project.chatAccount && (codex || !ref.sessionId)) {
    const account = (await import('./providerAccounts')).listProviderAccounts().find((a) => a.id === project.chatAccount)
    const threadId = codex?.id
    if (!account?.folder || !threadId) throw new Error('This OpenAI chat has no saved transcript yet.')
    const file = await findCodexRolloutSoon({ home: account.folder, threadId, projectPath: project.path, startedAt: codex.at || Date.now() })
    if (!file) throw new Error('The OpenAI transcript could not be found in this account.')
    const key = transcriptKey(file, ref.reader)
    let t = transcripts.get(key)
    if (!t) { t = newTranscript(file, project, threadId, undefined, false); t.key = key; t.provider = 'codex'; transcripts.set(t.key, t) }
    t.project = project
    await update(t)
    t.reset = false
    return t
  }
  if (ref.agentId) {
    // A thread that ran on an OpenAI account is a Codex agent's: its transcript is Codex's own.
    const run = getActivity(project.id).runs.find((r) => r.id === ref.agentId)
    // (loaded only here: provider accounts need Electron's key store, which modules that just read transcripts don't)
    const source = transcriptSourceFor(run, (await import('./providerAccounts')).listProviderAccounts())
    if (run && source.provider === 'codex') return loadCodex(project, run, source.home, ref.reader)
    const thread = await loadThread(project, ref.agentId, ref.reader)
    if (thread) return thread
  }
  let file: string
  let sessionId: string
  let own: AgentRun | undefined
  if (ref.agentId) {
    const found = agentFile(project, ref.agentId, ref.sessionId)
    if (!found) throw new Error("This worker's transcript wasn't found. Claude Code may have cleaned it up.")
    ;({ file, sessionId } = found)
  } else {
    sessionId = ref.sessionId ?? project.sessionId ?? ''
    if (!sessionId) throw new Error('This project has no conversation yet.')
    // Not written until something is said; it's followed from then on.
    file = sessionFile(project, sessionId) ?? path.join(projectDir(project), `${sessionId}.jsonl`)
    // A helper's own conversation (opened by its session id): read as that helper's, so the pictures it read or made,
    // their kept copies and its Visual review steps show in its thread (workerTranscriptCore.ts ownSessionRunOf).
    try {
      own = ownSessionRunOf(getActivity(project.id).runs, sessionId, project.sessionId)
    } catch {
      // Read as a plain conversation.
    }
  }
  const key = transcriptKey(file, ref.reader)
  let t = transcripts.get(key)
  if (!t) {
    t = newTranscript(file, project, sessionId, ref.agentId ?? own?.id, !own)
    t.key = key
    transcripts.set(t.key, t)
  }
  if (own && !t.agentId) t.agentId = own.id // opened before its run was recorded: its pictures show from the next update
  if (own && t.agentId === own.id) {
    t.agentType ??= own.worker
    t.description ??= own.task
  }
  t.project = project
  await update(t)
  t.reset = false
  return t
}

// A Codex agent's transcript: Codex's own record of the run, in the sign-in's Codex folder
// (codexTranscriptCore.ts finds it). Read only; followed while the run goes on.
async function loadCodex(project: Project, run: AgentRun, home: string | undefined, reader?: TranscriptRef['reader']): Promise<Transcript> {
  const file = home ? findCodexRollout({ home, startedAt: run.startedAt, projectPath: project.path, task: run.task, threadId: run.codexThreadId ?? codexThreadFor(run.id) }) : null
  if (!file) throw new Error(codexMissingMessage({ home, ended: !!run.endedAt }))
  const key = transcriptKey(file, reader)
  let t = transcripts.get(key)
  if (!t) {
    t = newTranscript(file, project, '', run.id, false)
    t.key = key
    t.provider = 'codex'
    t.agentType = run.worker
    t.description = run.task
    transcripts.set(t.key, t)
  }
  t.project = project
  await update(t)
  t.reset = false
  return t
}

// A worker whose thread was carried on by fresh workers (src/shared/threadChain.ts): one
// transcript with every worker's entries in order, and a divider where each handed over
// ("Handed over to Sonnet 5.5 · medium: its memory was very long"). It follows the
// latest worker's file. Null for a thread with one worker.
async function loadThread(project: Project, agentId: string, reader?: TranscriptRef['reader']): Promise<Transcript | null> {
  const group = threadOf(getActivity(project.id).runs, agentId)
  if (!group || group.segments.length < 2) return null
  const head = group.segments[group.segments.length - 1]
  const last = runTranscriptFile(project, head)
  if (!last) return null
  const key = `${transcriptKey(last.file, reader)}|${group.segments.map((s) => s.id).join(',')}`
  let t = transcripts.get(key)
  if (!t) {
    t = newTranscript(last.file, project, last.sessionId, head.id)
    t.key = key
    const changed = new Set<number>()
    for (let i = 0; i < group.segments.length - 1; i++) {
      const s = group.segments[i]
      const found = runTranscriptFile(project, s)
      if (found) {
        // Each worker's brief is from the orchestrator (hasUser: see userText).
        Object.assign(t, { file: found.file, offset: 0, rest: Buffer.alloc(0), hasUser: false })
        await readMore(t).catch(() => undefined)
      }
      const next = group.segments[i + 1]
      const w = workerByName(next.worker)
      const label = w ? workerLabel(w) : 'a fresh worker'
      add(t, changed, { kind: 'notice', id: `handover:${next.id}`, time: next.startedAt, text: handoverLine(label, handoverWhy(group, i)), tone: 'handover' })
    }
    t.base = { entries: [...t.entries], titles: { ...t.titles }, hasUser: false, tools: new Map(t.tools), seen: new Set(t.seen), imageLines: new Map(t.imageLines) }
    Object.assign(t, { file: last.file, offset: 0, rest: Buffer.alloc(0), size: 0, lastModified: 0, reset: false, hasUser: false })
    transcripts.set(key, t)
  }
  t.project = project
  await update(t)
  t.reset = false
  return t
}

function send(t: Transcript, changed: Set<number>): void {
  if (!t.ui || t.ui.isDestroyed()) return
  const reset = t.reset
  t.reset = false
  const rows = reset ? t.entries.map((e) => row(e, t)) : [...changed].sort((a, b) => a - b).map((i) => row(t.entries[i], t))
  const message: TranscriptUpdate = {
    key: t.key,
    reset,
    rows,
    count: t.entries.length,
    title: titleOf(t),
    size: t.size,
    lastModified: t.lastModified
  }
  t.ui.send('transcript:update', message)
}

// Follow the file while the transcript is open, so a running session's new
// entries show up.
function scheduleRead(t: Transcript): void {
  if (t.timer) return
  t.timer = setTimeout(async () => {
    t.timer = null
    const changed = await update(t).catch(() => new Set<number>())
    if (changed.size || t.reset) send(t, changed)
  }, 250)
}

function watch(t: Transcript): void {
  if (t.watcher) return
  const watcher = chokidar.watch(t.file, { ignoreInitial: true })
  t.watcher = watcher
  const read = () => scheduleRead(t)
  watcher.on('all', read)
  // Catch writes between the initial read and the watcher becoming ready.
  watcher.on('ready', read)
  watcher.on('error', () => {
    // It'll still show what was read.
  })
}

// A helper's Visual review recorded a step: every open transcript that shows it reads it now (live in its chat).
onReviewRecorded((projectId, runId) => {
  for (const t of transcripts.values()) {
    if (!t.ui || !t.watcher || t.project.id !== projectId || !t.agentId) continue
    if (reviewRunsOf(t).includes(runId)) scheduleRead(t)
  }
})

function unwatch(t: Transcript): void {
  if (t.timer) clearTimeout(t.timer)
  t.timer = null
  const watcher = t.watcher
  t.watcher = null
  try {
    watcher?.close().catch(() => {})
  } catch {
    // Closing a watcher that is still starting up can throw; it's going anyway.
  }
}

function get(key: string): Transcript {
  const t = transcripts.get(key)
  if (!t) throw new Error('This transcript is no longer open.')
  return t
}

export async function openTranscript(ui: WebContents, project: Project, ref: TranscriptRef): Promise<TranscriptInfo> {
  const t = await load(project, ref)
  t.ui = ui
  closeOnLeave(ui)
  watch(t)
  return {
    provider: t.provider ?? 'claude',
    key: t.key,
    sessionId: t.sessionId,
    agentId: t.agentId,
    agentType: t.agentType,
    title: titleOf(t),
    file: t.file,
    exists: fs.existsSync(t.file),
    size: t.size,
    lastModified: t.lastModified,
    rows: t.entries.map((e) => row(e, t))
  }
}

// A window that reloads (a live update) or closes never says it closed its
// transcripts: close them then, so their file watchers don't pile up.
const followed = new WeakSet<WebContents>()
function closeOnLeave(ui: WebContents): void {
  if (followed.has(ui)) return
  followed.add(ui)
  const closeAll = () => {
    for (const t of [...transcripts.values()]) if (t.ui === ui) closeTranscript(t.key)
  }
  ui.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) closeAll()
  })
  ui.once('destroyed', closeAll)
}

export function closeTranscript(key: string): void {
  const t = transcripts.get(key)
  if (!t) return
  unwatch(t)
  t.ui = null
  t.closedAt = Date.now()
  const closed = [...transcripts.values()].filter((x) => !x.ui).sort((a, b) => b.closedAt - a.closedAt)
  for (const old of closed.slice(KEEP_CLOSED)) transcripts.delete(old.key)
}

// One entry in full (the list has long fields shortened).
export function getEntry(key: string, index: number): TranscriptEntry | null {
  const t = get(key)
  const e = t.entries[index]
  const media = e ? mediaOf(t, e) : undefined
  return e ? { ...e, ...(media ? { media } : {}), textLength: e.text.length, inputLength: e.input?.length, outputLength: e.output?.length } : null
}

// Whose picture this is: the worker thread whose open transcript `key` lists `file` as a picture of entry `index`
// (threadMediaOf), so the thread view can show a helper's own pictures from its work folder or their kept copies
// (threadMediaCore.ts resolveHelperPicture), never a path the window made up. Null: not that entry's picture.
// `entryId`: the entry's own id (its picture is captured under it: keptPicturesCore.ts capturePicture); `inline`: which
// picture inside its tool result is this same file (a Read of it), so the capture can be made from exactly what the
// helper saw.
export function entryMediaOwner(key: unknown, index: unknown, file: unknown): { projectId: string; agentId: string; entryId: string; inline?: number } | null {
  if (typeof key !== 'string' || !Number.isInteger(index) || typeof file !== 'string') return null
  const t = transcripts.get(key)
  const e = t?.entries[index as number]
  if (!t?.agentId || !e) return null
  const want = file.replace(/\\/g, '/').toLowerCase()
  const item = (mediaOf(t, e) ?? []).find((i) => i.kind === 'image' && i.path?.toLowerCase() === want)
  if (!item) return null
  return { projectId: t.project.id, agentId: t.agentId, entryId: e.id || `#${e.index}`, ...(item.alsoInline !== undefined ? { inline: item.alsoInline } : {}) }
}

// The helper whose open transcript `key` is (null: not open, or not a helper's), so a picture its thread names that
// can't be shown is called "no longer available" only when Evani.App once kept a copy of it (artifactsControl.ts).
export function transcriptHelper(key: unknown): { projectId: string; agentId: string } | null {
  if (typeof key !== 'string') return null
  const t = transcripts.get(key)
  return t?.agentId ? { projectId: t.project.id, agentId: t.agentId } : null
}

// One picture a tool got back with no file (a screenshot), for the thread view: read again from its
// line in the transcript file (only an entry this open transcript recorded as having one), checked
// to be a real PNG, JPEG or WebP within the size and pixel caps. Null when it can't be shown.
export async function transcriptImage(key: unknown, index: unknown, n: unknown): Promise<{ src: string } | null> {
  if (typeof key !== 'string' || !Number.isInteger(index) || !Number.isInteger(n) || (n as number) < 0) return null
  const t = transcripts.get(key)
  const e = t?.entries[index as number]
  const at = t?.imageLines.get(index as number)
  if (!t || !e || e.kind !== 'tool' || !at || (n as number) >= (e.inlineImages ?? 0)) return null
  return readTranscriptImage(at, e.id, n as number)
}

export async function readTranscriptImage(at: LineAt, toolUseId: string, n: number): Promise<{ src: string } | null> {
  if (at.len <= 0 || at.len > MAX_IMAGE_LINE) return null
  let handle: fs.promises.FileHandle | null = null
  try {
    handle = await fs.promises.open(at.file, 'r')
    const buf = Buffer.alloc(at.len)
    const { bytesRead } = await handle.read(buf, 0, at.len, at.pos)
    if (bytesRead !== at.len) return null
    const o = JSON.parse(buf.toString('utf8'))
    const content = Array.isArray(o?.message?.content) ? o.message.content : []
    const result = content.find((b: any) => b?.type === 'tool_result' && b.tool_use_id === toolUseId)
    const pictures = Array.isArray(result?.content) ? result.content.filter((b: any) => b?.type === 'image' && typeof b.source?.data === 'string') : []
    const source = pictures[n]?.source
    const mime = String(source?.media_type ?? '')
    if (!INLINE_PICTURE_TYPES.has(mime) || source.type !== 'base64' || source.data.length > (MAX_INLINE_PICTURE_BYTES * 4) / 3 + 4) return null
    const bytes = Buffer.from(source.data, 'base64')
    if (!bytes.length || bytes.length > MAX_INLINE_PICTURE_BYTES) return null
    inspectStaticRaster(bytes, mime) // a real picture of that type: max 4096 per side, no animation
    return { src: `data:${mime};base64,${bytes.toString('base64')}` }
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

// A tool's input as the viewer shows it (worked out once per input).
const shownInputs = new WeakMap<TranscriptEntry, { json: string; text: string }>()
function shownInput(e: TranscriptEntry): string | undefined {
  if (e.input === undefined) return undefined
  let shown = shownInputs.get(e)
  if (shown?.json !== e.input) {
    shown = { json: e.input, text: readableInput(e.input) }
    shownInputs.set(e, shown)
  }
  return shown.text
}

// Entries containing the text (any case), with how often.
export async function searchTranscript(key: string, query: string): Promise<TranscriptMatch[]> {
  const t = get(key)
  if (!query.trim()) return []
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  const matches: TranscriptMatch[] = []
  for (let i = 0; i < t.entries.length && matches.length < MAX_MATCHES; i++) {
    const e = t.entries[i]
    let count = 0
    for (const field of [e.label, e.name, e.text, e.images?.join('\n'), shownInput(e), e.output]) {
      if (!field) continue
      pattern.lastIndex = 0
      while (count < 1000 && pattern.exec(field)) count++
    }
    if (count) matches.push({ index: i, count })
    // Let everything else (the chat, hooks) have a turn on long transcripts.
    if (i % 2000 === 1999) await new Promise((resolve) => setImmediate(resolve))
  }
  return matches
}

// ---- The project's sessions and their workers ----

interface Summary {
  mtimeMs: number
  size: number
  title: string
  createdAt?: number
}
const summaries = new Map<string, Summary>()

// A first prompt as a title: wrapped text (relayed notes and the like) loses its tags.
function promptTitle(content: unknown): string | undefined {
  const text = (typeof content === 'string' ? content : Array.isArray(content) ? content.find((b: any) => b?.type === 'text')?.text : '') ?? ''
  if (!text.trim() || /^<(command-|local-command|system-reminder|task-notification|(?:evani|vibedeck)-reply-style)/.test(text.trimStart())) return undefined
  const inner = tag(text, 'note') ?? text.match(/<message\b[^>]*>([\s\S]*?)<\/message>/)?.[1] ?? text
  const clean = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return clean ? clean.slice(0, 120) : undefined
}

// A session's title from the start and end of its file (titles can change
// as it goes; the last one wins).
async function summarize(file: string, stat: fs.Stats): Promise<Summary> {
  const cached = summaries.get(file)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached
  const handle = await fs.promises.open(file, 'r')
  let custom: string | undefined
  let ai: string | undefined
  let prompt: string | undefined
  let createdAt: number | undefined
  try {
    const read = async (from: number, to: number) => {
      const buffer = Buffer.alloc(Math.max(0, Math.min(to, stat.size) - from))
      if (buffer.length) await handle.read(buffer, 0, buffer.length, from)
      return buffer
    }
    const scan = (buffer: Buffer, isHead: boolean) => {
      for (const line of buffer.toString('utf8').split('\n')) {
        if (!line.includes('"type"')) continue
        let o: any
        try {
          o = JSON.parse(line)
        } catch {
          continue // cut off at the edge of what was read
        }
        if (o.type === 'custom-title' && o.customTitle) custom = String(o.customTitle)
        else if (o.type === 'ai-title' && o.aiTitle) ai = String(o.aiTitle)
        else if (o.type === 'summary' && o.summary) ai ??= String(o.summary)
        if (!isHead) continue
        if (!createdAt && o.timestamp) createdAt = Date.parse(o.timestamp) || undefined
        if (!prompt && o.type === 'user' && !o.isMeta && !o.isSidechain) prompt = promptTitle(o.message?.content)
        if (!prompt && o.type === 'queue-operation' && o.operation === 'enqueue') prompt = promptTitle(o.content)
      }
    }
    // The first prompt is usually near the start; look further only if it isn't.
    const HEAD = 64 * 1024
    scan(await read(0, HEAD), true)
    if (!prompt && stat.size > HEAD) scan(await read(HEAD, 512 * 1024), true)
    if (stat.size > HEAD) scan(await read(Math.max(HEAD, stat.size - HEAD), stat.size), false)
  } finally {
    await handle.close()
  }
  const summary = { mtimeMs: stat.mtimeMs, size: stat.size, title: custom || ai || prompt || 'Untitled conversation', createdAt }
  summaries.set(file, summary)
  return summary
}

export async function listProjectSessions(project: Project): Promise<TranscriptSession[]> {
  // Every account's copy of the project's folder; a conversation moved to
  // another account is listed once, from the project's own account.
  const entries: { dir: string; name: string }[] = []
  for (const account of accountsOf(project)) {
    const dir = projectDir(project, account)
    try {
      for (const name of await fs.promises.readdir(dir)) entries.push({ dir, name })
    } catch {
      // Claude Code hasn't been used in this folder with this account.
    }
  }
  const sessions: TranscriptSession[] = []
  const listed = new Set<string>()
  for (const { dir, name } of entries) {
    if (!name.endsWith('.jsonl') || name.startsWith('agent-')) continue
    const file = path.join(dir, name)
    const sessionId = name.slice(0, -'.jsonl'.length)
    if (listed.has(sessionId)) continue
    listed.add(sessionId)
    try {
      const stat = await fs.promises.stat(file)
      const s = await summarize(file, stat)
      sessions.push({ sessionId, title: s.title, createdAt: s.createdAt, lastModified: stat.mtimeMs, size: stat.size, current: !project.chatAccount && sessionId === project.sessionId })
    } catch {
      // Gone while listing.
    }
  }
  // The current conversation even if nothing has been said yet (or it's stored elsewhere).
  if (project.chatAccount) {
    const home = (await import('./providerAccounts')).listProviderAccounts().find(a => a.id === project.chatAccount)?.folder
    if (home) for (const { id, at, current } of codexThreads(project)) {
      if (listed.has(id) || !ID.test(id)) continue
      const file = await findCodexRolloutSoon({ home, threadId: id, projectPath: project.path, startedAt: at || Date.now() })
      const stat = file && await fs.promises.stat(file).catch(() => null)
      if (!stat) continue
      listed.add(id)
      sessions.push({ sessionId: id, title: current ? 'Codex conversation' : 'Codex conversation before handoff',
        createdAt: at || stat.birthtimeMs, lastModified: stat.mtimeMs, size: stat.size, current })
    }
  } else if (project.sessionId && !sessions.some((s) => s.current)) {
    const file = sessionFile(project, project.sessionId)
    const stat = file ? await fs.promises.stat(file).catch(() => null) : null
    const s = file && stat ? await summarize(file, stat).catch(() => null) : null
    sessions.push({
      sessionId: project.sessionId,
      title: s?.title ?? 'Current conversation (nothing said yet)',
      createdAt: s?.createdAt,
      lastModified: stat?.mtimeMs ?? Date.now(),
      size: stat?.size ?? 0,
      current: true
    })
  }
  return sessions.sort((a, b) => b.lastModified - a.lastModified)
}

export async function listWorkers(project: Project, sessionId: string): Promise<TranscriptWorker[]> {
  if (!ID.test(sessionId)) return []
  const main = sessionFile(project, sessionId)
  if (!main) return []
  const dir = path.join(main.slice(0, -'.jsonl'.length), 'subagents')
  let names: string[] = []
  try {
    names = await fs.promises.readdir(dir)
  } catch {
    return []
  }
  const workers: (TranscriptWorker & { startedAt: number })[] = []
  for (const name of names) {
    const agentId = name.match(/^agent-([A-Za-z0-9_-]+)\.jsonl$/)?.[1]
    if (!agentId) continue
    const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null)
    if (!stat) continue
    const meta = await readMetaSoon(path.join(dir, `agent-${agentId}.meta.json`))
    workers.push({
      agentId,
      agentType: meta.agentType || 'agent',
      description: meta.description || 'Worker',
      lastModified: stat.mtimeMs,
      size: stat.size,
      startedAt: stat.birthtimeMs || stat.mtimeMs
    })
  }
  return workers.sort((a, b) => a.startedAt - b.startedAt).map(({ startedAt: _, ...w }) => w)
}

// ---- A worker's tool calls, for Threads' review states (threadReview.ts) ----

export interface AgentScan {
  file: string
  size: number
  mtimeMs: number
  tools: { name: string; input: string; time: number; isError?: boolean; endTime?: number; reportedAt?: number }[] // input is JSON; endTime: its result came; reportedAt: a background command's report
  lastText: string // its last reply
  report: string // its final report: the last reply, unless that is a short note after an earlier report (finalReport.ts)
  pictures: string[] // pictures its updates showed as Markdown (WORK-18), for the kept files (artifactsControl.ts)
  // Every picture file its entries name (threadMediaOf), each with its entry, so each is captured the moment it appears
  // (artifactsControl.ts captureThreadPictures). `inline`: where the same picture sits inside the entry's tool result.
  media: { entry: string; path: string; guessed?: boolean; inline?: { at: LineAt; n: number } }[]
}

// Each entry's pictures, worked out once per entry (a scan reads the whole transcript again each time it changes).
const scanMediaCache = new Map<string, ThreadMediaItem[]>()
// Named near the memory limit and let go there (memoryGuardCore.ts): the next scan works the pictures out again.
holdMemory({ name: 'thread picture scans', size: () => ({ items: [...scanMediaCache.values()].reduce((n, v) => n + v.length, 0) }), shed: () => scanMediaCache.clear() })
const SCAN_MEDIA_KEEP = 20_000
const SCAN_MEDIA_MAX = 4000 // pictures listed per scan

// Read a worker's transcript once with the parser above, keep only its tool
// calls and last reply, and let the rest go (nothing is kept here).
// `own`: an own-session worker's session and account, so its <workerSessionId>.jsonl is found.
// `withMedia`: also list every picture its entries name (only the kept-pictures keeper asks: the reviews' scans of
// hundreds of threads don't need it).
export async function scanAgentTranscript(project: Project, agentId: string, sessionId?: string, own?: Omit<WorkerTranscriptRun, 'id'>, withMedia = false, located?: { file: string; sessionId: string }): Promise<AgentScan | null> {
  if (!ID.test(agentId) || (sessionId && !ID.test(sessionId))) return null
  const found = located ?? await runTranscriptFileSoon(project, {
    id: agentId, sessionId: sessionId ?? own?.sessionId, workerSessionId: own?.workerSessionId, account: own?.account,
    codexThreadId: own?.codexThreadId, codexModel: own?.codexModel
  })
  if (!found) return null
  // No meta file: the scan doesn't need the worker's name, and reading it is
  // one more blocking disk read per worker (a thread with 140 workers adds up).
  const t = newTranscript(found.file, project, found.sessionId, agentId, false)
  await update(t)
  const tools: AgentScan['tools'] = []
  let lastText = ''
  let report = ''
  const pictures: string[] = []
  const media: AgentScan['media'] = []
  for (const e of t.entries) {
    if (withMedia && media.length < SCAN_MEDIA_MAX && ['tool', 'assistant', 'user'].includes(e.kind) && (e.kind !== 'tool' || e.done !== false)) {
      const sig = `${found.file}|${e.index}|${e.id}|${e.text.length}|${e.input?.length}|${e.output?.length}|${e.isError}|${e.inlineImages}|${project.path}`
      let items = scanMediaCache.get(sig)
      if (!items) {
        try {
          items = mediaMadeByHelper(threadMediaOf(e, project.path), e, startOfTranscript(t))
        } catch {
          items = []
        }
        scanMediaCache.set(sig, items)
        if (scanMediaCache.size > SCAN_MEDIA_KEEP) scanMediaCache.delete(scanMediaCache.keys().next().value!)
      }
      const at = t.imageLines.get(e.index)
      for (const i of items) {
        if (i.kind !== 'image' || !i.path || i.placeholder) continue
        media.push({
          entry: e.id || `#${e.index}`,
          path: i.path,
          ...(i.guessed ? { guessed: true } : {}),
          ...(at && i.alsoInline !== undefined ? { inline: { at, n: i.alsoInline } } : {})
        })
      }
    }
    if (e.kind === 'tool') tools.push({ name: e.name ?? '', input: e.input ?? '', time: e.time, isError: e.isError, ...(e.endTime ? { endTime: e.endTime } : {}), ...(e.reportedAt ? { reportedAt: e.reportedAt } : {}) })
    else if (e.kind === 'assistant') {
      lastText = e.text
      report = keepFinalReport(report, e.text)
      if (pictures.length < 120 && e.text.includes('![')) {
        try {
          for (const i of threadMediaOf(e, project.path)) if (i.markdown && i.kind === 'image' && i.path && !pictures.includes(i.path)) pictures.push(i.path)
        } catch {
          // Kept without them.
        }
      }
    }
  }
  return { file: found.file, size: t.size, mtimeMs: t.lastModified, tools, lastText, report, pictures: pictures.slice(0, 120), media }
}

// ---- Export ----

const exported = new Set<string>()

function stamp(ms: number): string {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

// A fenced code block that the text inside can't close early.
function fence(text: string, language = ''): string {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  const marks = '`'.repeat(Math.max(3, longest + 1))
  return `${marks}${language}\n${text}\n${marks}\n`
}

const quote = (text: string) =>
  text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function markdownEntry(e: TranscriptEntry, options: TranscriptExportOptions, assistant = 'Claude'): string {
  const when = e.time ? ` · ${stamp(e.time)}` : ''
  switch (e.kind) {
    case 'user': {
      const names: Record<string, string> = { orchestrator: 'Orchestrator', queued: 'You (sent while the agent was working)', command: 'You ran a command' }
      const who = names[e.from ?? ''] ?? 'You'
      const images = e.images?.length ? `\n\n${e.images.map((i) => `[image: ${i}]`).join('\n')}` : ''
      return `### ${who}${when}\n\n${e.text}${images}\n\n`
    }
    case 'assistant':
      return `### ${assistant}${when}\n\n${e.text}\n\n`
    case 'thinking':
      return options.thinking ? `> **Thinking**${when}\n>\n${quote(e.text)}\n\n` : ''
    case 'tool': {
      const status = e.status ? ` · ${e.status}` : ''
      let text = `**Tool: ${e.name}** · ${e.label}${status}${when}\n\n${fence(e.input ?? '', 'json')}`
      // A worker's report is part of the conversation, so it's always kept.
      const report = e.name === 'Agent' || e.name === 'Task'
      if ((options.toolOutputs || report) && e.output !== undefined) {
        text += `\n${e.isError ? 'Error' : report ? 'Report' : 'Result'}:\n\n${fence(e.output || '(no output)')}`
      }
      return text + '\n'
    }
    case 'task':
      return `**${e.label}**${e.status ? ` · ${e.status}` : ''}${when}\n\n${e.text ? quote(e.text) + '\n\n' : ''}`
    case 'context':
      return `<details><summary>${escapeHtml(e.label ?? 'Context')}${when}</summary>\n\n${fence(e.text)}\n</details>\n\n`
    case 'notice':
      return `*${e.tone === 'error' ? 'Error' : 'Notice'}${when}:* ${e.text.trim()}\n\n`
    case 'review': {
      const pictures = e.review?.pictures?.length ? `\n\n${e.review.pictures.map((p) => `- ${p.role === 'reference' ? `${REVIEW_TARGET_HEADING}: ` : ''}${p.label}: ${p.file}`).join('\n')}` : ''
      return `#### ${e.label ?? 'QQloop visual review'}${when}\n\n${e.text.trim()}${pictures}\n\n`
    }
  }
}

// Writes in large pieces so a long transcript doesn't need one huge string.
async function writer(file: string) {
  const handle = await fs.promises.open(file, 'w')
  let parts: string[] = []
  let size = 0
  const flush = async () => {
    if (!parts.length) return
    const text = parts.join('')
    parts = []
    size = 0
    await handle.write(text)
  }
  return {
    add: async (text: string) => {
      text = redactSecrets(text) // an export never carries key-vault secrets (secretRedact.ts)
      parts.push(text)
      size += text.length
      if (size > 1 << 20) await flush()
    },
    close: async () => {
      try {
        await flush()
      } finally {
        await handle.close()
      }
    }
  }
}

async function writeEntries(out: Awaited<ReturnType<typeof writer>>, t: Transcript, options: TranscriptExportOptions): Promise<void> {
  for (const e of t.entries) {
    const text = markdownEntry(e, options, t.provider === 'codex' ? 'Codex' : 'Claude')
    if (text) await out.add(text)
  }
}

async function writeMarkdown(t: Transcript, file: string, options: TranscriptExportOptions): Promise<void> {
  const out = await writer(file)
  try {
    let first = 0
    let last = 0
    for (const e of t.entries) {
      if (!e.time) continue
      first ||= e.time
      last = Math.max(last, e.time)
    }
    const facts = [
      `- Project: ${t.project.name} (${t.project.path})`,
      t.provider === 'codex'
        ? `- Worker: ${t.agentType ?? 'agent'} (thread ${t.agentId}), run by Codex on an OpenAI account`
        : t.agentId
        ? `- Worker: ${t.agentType ?? 'agent'} (agent ${t.agentId}) in session ${t.sessionId}`
        : `- Orchestrator conversation: session ${t.sessionId}`,
      first ? `- From ${stamp(first)} to ${stamp(last)}` : '',
      `- Exported from Evani.App on ${stamp(Date.now())}. Tool outputs ${options.toolOutputs ? 'included' : 'left out'}; ` +
        `thinking ${options.thinking ? 'included' : 'left out'}; images replaced by placeholders.`
    ]
    await out.add(`# ${titleOf(t)}\n\n${facts.filter(Boolean).join('\n')}\n\n---\n\n`)
    await writeEntries(out, t, options)
    // Each worker the conversation started, after it.
    if (options.workers && !t.agentId) {
      const done = new Set<string>()
      for (const e of t.entries) {
        if (e.kind !== 'tool' || !e.agentId || done.has(e.agentId) || (e.name !== 'Agent' && e.name !== 'Task')) continue
        done.add(e.agentId)
        const found = agentFile(t.project, e.agentId, t.sessionId)
        if (!found) continue
        const w = newTranscript(found.file, t.project, found.sessionId, e.agentId)
        await readMore(w)
        await out.add(`---\n\n## Worker: ${w.agentType ?? e.agentType ?? 'agent'} · ${titleOf(w)}\n\n`)
        await writeEntries(out, w, options)
      }
    }
  } finally {
    await out.close()
  }
}

// The raw transcript, line for line, with image data replaced by placeholders.
async function writeJsonl(source: string, file: string): Promise<void> {
  const out = await writer(file)
  const input = fs.createReadStream(source, 'utf8')
  try {
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      let text = line
      if (line.includes('"base64"') || line.includes('data:image/')) {
        try {
          text = JSON.stringify(stripImages(JSON.parse(line)))
        } catch {
          // Not JSON: copied as it is.
        }
      }
      await out.add(text + '\n')
    }
  } finally {
    input.destroy()
    await out.close()
  }
}

const safeName = (text: string) =>
  text
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, '')

export async function exportTranscript(win: BrowserWindow | null, key: string, options: TranscriptExportOptions): Promise<string | null> {
  const t = get(key)
  await update(t)
  const markdown = options.format === 'markdown'
  if (!markdown && !fs.existsSync(t.file)) throw new Error('Nothing has been written to this transcript yet.')
  const name = `${safeName(t.project.name)} - ${safeName(titleOf(t)) || 'transcript'}${t.agentId ? ' (worker)' : ''}`
  const saveOptions = {
    title: markdown ? 'Export transcript as Markdown' : 'Save a copy of the raw transcript',
    defaultPath: path.join(app.getPath('downloads'), `${name}.${markdown ? 'md' : 'jsonl'}`),
    filters: markdown ? [{ name: 'Markdown', extensions: ['md'] }] : [{ name: 'JSON Lines', extensions: ['jsonl'] }]
  }
  const result = win ? await dialog.showSaveDialog(win, saveOptions) : await dialog.showSaveDialog(saveOptions)
  if (result.canceled || !result.filePath) return null
  if (path.resolve(result.filePath) === path.resolve(t.file)) throw new Error("That's the transcript itself. Pick another file.")
  if (markdown) await writeMarkdown(t, result.filePath, options)
  else await writeJsonl(t.file, result.filePath)
  exported.add(result.filePath)
  return result.filePath
}

// Show an exported file in Explorer / Finder (only files exported here).
export function revealExport(file: string): void {
  if (exported.has(file)) shell.showItemInFolder(file)
}
