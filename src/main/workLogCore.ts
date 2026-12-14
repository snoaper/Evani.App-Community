// A finished worker's work log, whichever AI it ran on. Electron-free (tests/workLog.test.mjs).
//
// The delivery checks (threadRepair.ts: the confirmation pass, the orchestrator's own evidence check
// and thread_edit's delivered check) read what a worker did: the steps it took (to see its checks
// after its last change) and its last words (its final report). They only ever looked for Claude
// Code's transcript, so a finished OpenAI (Codex) job read as "missing its work log"
// (2026-10-27, "Find the Evani scene engine"). Codex keeps its own record of each run in the sign-in's
// CODEX_HOME (codexTranscriptCore.ts findCodexRollout); this reads it into the same steps.
//
// An AI whose log can't be read gives a plain reason (UNREADABLE) instead of a missing file, so the
// evidence check falls back to the report plus git (deliveryEvidenceCore.ts logUnreadable).

import { codexOutcome, commandText, patchFiles, SHELL } from './codexTranscriptCore'
import type { ToolEvent } from './doneGateCore'
import { transcriptEvents } from './doneGateCore'

export const UNREADABLE = "this AI's work log can't be read"

export interface WorkLog {
  engine: string // 'claude', 'codex', or another AI's name
  file: string | null // the log file, when one was found
  events: ToolEvent[] | null // its steps; null: no log (or not readable)
  lastWords: string | null // its last reply (its final report)
  unreadable?: string // why a non-Claude AI's log can't be read, in plain words (UNREADABLE first)
}

export interface WorkLogDeps {
  claudeFile(): string | null | Promise<string | null>
  codexFile(home: string): string | null | Promise<string | null>
  readText(file: string, max?: number): Promise<string> // throws when it can't be read (or is bigger than max bytes)
  claudeLastWords(file: string): string | null // pausedWorkersCore.ts readLastWords
}

const MAX_LAST = 1500
export const MAX_CODEX_LOG = 64 * 1024 * 1024 // a Codex record bigger than this isn't read (as for its timing)

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((c: any) => (typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n')
}

const parseLine = (line: string): any => {
  try {
    return JSON.parse(line)
  } catch {
    return null // a half-written last line
  }
}

// Every step in a Codex rollout, in the shape the checks read (doneGateCore.ts ToolEvent):
//   a shell command  -> Bash { command }, with its output and whether it failed;
//   apply_patch      -> one Edit { file_path } for each file the patch adds, updates or deletes;
//   anything else (a tool server's tools) -> under its own name, with its arguments.
export function codexToolEvents(jsonl: string): ToolEvent[] {
  const events: ToolEvent[] = []
  const byCall = new Map<string, ToolEvent[]>()
  for (const line of String(jsonl ?? '').split('\n')) {
    if (!line.includes('_call')) continue
    const o = parseLine(line)
    if (o?.type !== 'response_item' || !o.payload || typeof o.payload !== 'object') continue
    const p = o.payload
    const type = String(p.type ?? '')
    if (type === 'function_call' || type === 'custom_tool_call' || type === 'local_shell_call') {
      const callId = String(p.call_id ?? p.id ?? '')
      if (!callId || byCall.has(callId)) continue
      const name = String(p.name ?? (type === 'local_shell_call' ? 'shell' : type.replace(/_call$/, ''))).replace(/^multi_agent[./_]/, '')
      let args: any
      const raw = typeof p.arguments === 'string' ? p.arguments : typeof p.input === 'string' ? p.input : null
      if (type === 'local_shell_call') args = p.action ?? {}
      else if (raw !== null) {
        try {
          args = JSON.parse(raw)
        } catch {
          args = name === 'apply_patch' ? { patch: raw } : { input: raw }
        }
      } else {
        const { type: _t, id: _i, call_id: _c, status: _s, ...rest } = p
        args = rest
      }
      const made: ToolEvent[] = []
      if (SHELL.test(name)) made.push({ id: callId, name: 'Bash', input: { command: commandText(args) } })
      else if (name === 'apply_patch') {
        const patch = typeof args?.patch === 'string' ? args.patch : typeof args?.input === 'string' ? args.input : raw ?? ''
        patchFiles(patch).forEach((file, i) => made.push({ id: i ? `${callId}#${i}` : callId, name: 'Edit', input: { file_path: file } }))
      } else made.push({ id: callId, name, input: args && typeof args === 'object' ? args : {} })
      byCall.set(callId, made)
      events.push(...made)
    } else if (type.endsWith('_call_output')) {
      const made = byCall.get(String(p.call_id ?? ''))
      if (!made?.length) continue // its call isn't in this file
      const { text, failed } = codexOutcome(p.output)
      const error = failed || (made[0].name === 'Edit' && /^\s*apply_patch verification failed/i.test(text))
      const result = { error, text: text.length > 6000 ? text.slice(-6000) : text }
      for (const e of made) e.result = result
    }
  }
  return events
}

// What a Codex worker last said (its final report): the last reply that isn't a progress note, else
// the last reply of any kind. Null when it said nothing.
export function codexLastWords(jsonl: string): string | null {
  const lines = String(jsonl ?? '').split('\n')
  let progress: string | null = null
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue
    const o = parseLine(lines[i])
    const p = o?.payload
    if (!p || typeof p !== 'object') continue
    let text = ''
    let isProgress = false
    if (o.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
      text = textOf(Array.isArray(p.content) ? p.content.filter((c: any) => typeof c === 'string' || ['output_text', 'text'].includes(c?.type)) : p.content).trim()
      isProgress = p.phase === 'commentary' || p.channel === 'commentary'
    } else if (o.type === 'event_msg' && p.type === 'agent_message') {
      text = String(p.message ?? '').trim()
      isProgress = p.phase === 'commentary'
    } else if (o.type === 'event_msg' && p.type === 'task_complete' && typeof p.last_agent_message === 'string') text = p.last_agent_message.trim()
    if (!text) continue
    if (!isProgress) return text.length > MAX_LAST ? `…${text.slice(-MAX_LAST)}` : text
    progress ??= text
  }
  return progress === null ? null : progress.length > MAX_LAST ? `…${progress.slice(-MAX_LAST)}` : progress
}

// The worker's log, for the AI it ran on. `source` is what transcriptSourceFor decided.
export async function readWorkLog(source: { provider: string; home?: string }, d: WorkLogDeps): Promise<WorkLog> {
  if (source.provider === 'claude') {
    // As before: Claude Code's transcript, its steps and its last words. Missing: no steps.
    const file = await d.claudeFile()
    let events: ToolEvent[] | null = null
    if (file) {
      try {
        events = transcriptEvents(await d.readText(file))
      } catch {
        events = null
      }
    }
    return { engine: 'claude', file, events, lastWords: file ? d.claudeLastWords(file) : null }
  }
  const engine = source.provider || 'unknown'
  if (engine !== 'codex') return { engine, file: null, events: null, lastWords: null, unreadable: `${UNREADABLE} (${engine})` }
  if (!source.home) return { engine, file: null, events: null, lastWords: null, unreadable: `${UNREADABLE}: its OpenAI account is no longer in Evani.App` }
  let file: string | null = null
  try {
    file = await d.codexFile(source.home)
  } catch {
    file = null
  }
  if (!file) return { engine, file: null, events: null, lastWords: null, unreadable: `${UNREADABLE}: Codex has no record of it (it may have been cleared)` }
  try {
    const text = await d.readText(file, MAX_CODEX_LOG)
    return { engine, file, events: codexToolEvents(text), lastWords: codexLastWords(text) }
  } catch {
    return { engine, file, events: null, lastWords: null, unreadable: `${UNREADABLE}: Codex's record of it couldn't be opened` }
  }
}
