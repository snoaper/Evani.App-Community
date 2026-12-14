import type { ThreadMediaItem } from './threadMedia'
import type { ReviewEntryInfo } from './reviewRounds'

// Types for transcripts: the full record of a conversation (the project's
// orchestrator session, or one worker agent), read from the JSONL files Claude
// Code keeps under ~/.claude/projects. Shared by the main process, the preload
// bridge and the transcript viewer.

// Which transcript to open. No sessionId means the project's current
// orchestrator conversation; an agentId means one of its worker agents.
export interface TranscriptRef {
  sessionId?: string
  agentId?: string
  // Independent subscription: closing the full viewer must not stop the worker chat's feed.
  reader?: 'worker-chat' | `worker-chat-${string}`
}

//   user       a message you sent (or, in a worker's transcript, the orchestrator's task)
//   assistant  Claude's reply text
//   thinking   Claude's thinking
//   tool       one tool call with its input and result (Agent calls start workers)
//   task       a background worker or command reporting back
//   context    text Claude Code added to the conversation (reminders, summaries, relayed notes)
//   notice     something that happened: compacting, an API error, an interruption
//   review     a step of the worker's Visual review: what its reviewer was shown and said, and what it asked
//              (src/shared/reviewRounds.ts; kept beside the transcript by Evani.App, not in Claude Code's file)
export type TranscriptKind = 'user' | 'assistant' | 'thinking' | 'tool' | 'task' | 'context' | 'notice' | 'review'

export interface TranscriptEntry {
  index: number // position in the transcript
  kind: TranscriptKind
  id: string
  time: number // ms since epoch, 0 if unknown
  text: string // the message, thinking, report or notice (empty for tools)
  phase?: 'commentary' | 'final' // Codex public messages, when its transcript records this
  label?: string // a one-line heading: the tool call described, a worker's task, what some context is
  from?: 'orchestrator' | 'queued' | 'command' // user entries you didn't type in the usual way
  images?: string[] // placeholders, e.g. "image/png, 82 KB" (image data is never sent)
  // Tools
  name?: string
  input?: string // JSON
  output?: string
  isError?: boolean
  done?: boolean
  endTime?: number
  reportedAt?: number // a command run in the background: when its report came back (its task notification)
  // Workers: the agent a tool call started or messaged, or that a task report came from
  agentId?: string
  agentType?: string
  status?: string // e.g. completed, killed, async_launched
  tone?: 'info' | 'error' | 'handover' // handover: the divider where a thread's worker handed over to a fresh one
  // Pictures, videos and links it looked at, made or opened (src/shared/threadMedia.ts), worked out
  // from the whole entry before the list shortens it. Optional: older readers and entries go without.
  media?: ThreadMediaItem[]
  inlineImages?: number // a tool result's pictures with no file (screenshots), fetched one by one (transcript:image)
  // The folder the agent was working in when it wrote this entry (its transcript line's cwd), only when that isn't the
  // project folder: the names it printed relative to it (work/a/views.png) are found there (src/shared/threadMedia.ts).
  cwd?: string
  review?: ReviewEntryInfo // kind 'review': who, which round and step, the pictures it used (src/shared/reviewRounds.ts)
  // The list sends entries with long fields shortened; fetch the entry for all of it.
  partial?: boolean
  textLength?: number
  inputLength?: number
  outputLength?: number
}

// One of the project's past (or current) orchestrator conversations.
export interface TranscriptSession {
  sessionId: string
  title: string
  createdAt?: number
  lastModified: number
  size: number // bytes on disk
  current: boolean // the conversation the project's chat continues
}

// A worker agent that ran in a session.
export interface TranscriptWorker {
  agentId: string
  agentType: string
  description: string
  lastModified: number
  size: number
}

// Which AI wrote a transcript: Claude Code's own files, or a Codex agent's (a worker on an OpenAI account).
export type TranscriptProvider = 'claude' | 'codex'

// The tool calls that start, message or wait for workers (Claude's Agent/Task/SendMessage, Codex's
// sub-agent tools): the viewer lists them under Workers, not Tool calls.
const WORKER_TOOLS = new Set([
  'Agent',
  'Task',
  'SendMessage',
  'spawn_agent',
  'send_input',
  'send_message',
  'followup_task',
  'assign_task',
  'wait_agent',
  'close_agent',
  'resume_agent',
  'list_agents'
])
export const isWorkerToolName = (name: string | undefined): boolean => !!name && WORKER_TOOLS.has(name)

export interface TranscriptInfo {
  provider?: TranscriptProvider // unset: Claude
  key: string // pass this back to the other transcript calls
  sessionId: string
  agentId?: string
  agentType?: string
  title: string
  file: string // where Claude Code (or Codex) keeps it
  exists: boolean // false until the conversation has started
  size: number
  lastModified: number
  rows: TranscriptEntry[] // every entry, long fields shortened
}

// New or changed entries in an open transcript (it's still being written).
export interface TranscriptUpdate {
  key: string
  reset: boolean // the file was replaced: `rows` is the whole transcript
  rows: TranscriptEntry[]
  count: number
  title: string
  size: number
  lastModified: number
}

// An entry that matches a search, and how many times.
export interface TranscriptMatch {
  index: number
  count: number
}

export interface TranscriptExportOptions {
  format: 'markdown' | 'jsonl'
  toolOutputs: boolean // include what each tool returned (Markdown only)
  thinking: boolean // include Claude's thinking (Markdown only)
  workers: boolean // append each worker's transcript (Markdown, orchestrator sessions only)
}

// A tool's input (JSON) as "name: value" lines, with long text such as a
// command, a file's new content or a worker's prompt shown as it is. The
// viewer shows this, and search looks in it.
export function readableInput(json: string | undefined): string {
  if (!json) return ''
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return json
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return json
  return Object.entries(value)
    .map(([name, v]) =>
      typeof v === 'string' ? (v.includes('\n') ? `${name}:\n${v}\n` : `${name}: ${v}`) : `${name}: ${JSON.stringify(v, null, 2)}`
    )
    .join('\n')
}
