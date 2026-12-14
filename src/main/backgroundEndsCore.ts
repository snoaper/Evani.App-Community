// How a background command ended, as Evani.App heard it live (2026-10-31: helpers re-ran `npm run test:quick` up to three
// times because the merge gate only saw a foreground run). Claude Code tells a helper's session when a background command
// ends (a <task-notification> turn, or a system task_notification message) at once, but writes it into the helper's
// transcript later, in batches; the gate read only the transcript, so a check that had already passed still read
// "ran in the background and Evani.App hasn't seen it pass". The same live stream the computer queue reads
// (computerQueue.ts queueSdkMessage) now also lands here: the gate counts a background check from its REAL end (status and
// exit code, and the end of its output file: doneGateCore.ts resolveBackground), never from the helper's word.
// The computer queue itself keeps no exit codes (it only gives the slot back), so this is where they are kept.
// Electron-free; bounded.

import { notificationsIn, type BackgroundResult } from '../shared/qqAuto'

const KEEP = 400 // endings kept (the oldest go first)

export interface BackgroundEnds {
  /** One stream message from a Claude session (user turn or system message). Never throws. */
  note(m: any): void
  /** Every ending seen, by the tool call that started the command. */
  results(): ReadonlyMap<string, BackgroundResult>
  clear(): void
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b: any) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : typeof b?.content === 'string' ? b.content : '')).join('\n')
}

export function createBackgroundEnds(): BackgroundEnds {
  const seen = new Map<string, BackgroundResult>()
  const keep = (r: BackgroundResult) => {
    seen.delete(r.toolUseId) // latest last
    seen.set(r.toolUseId, r)
    while (seen.size > KEEP) seen.delete(seen.keys().next().value!)
  }
  return {
    note(m) {
      try {
        if (!m) return
        if (m.type === 'user') {
          const text = textOf(m.message?.content)
          if (text.includes('<task-notification>')) for (const r of notificationsIn(text).values()) keep(r)
          return
        }
        if (m.type === 'system' && m.subtype === 'task_notification' && typeof m.tool_use_id === 'string' && typeof m.status === 'string') {
          const code = String(m.summary ?? '').match(/\(exit code (-?\d+)\)/)
          keep({ toolUseId: m.tool_use_id, status: m.status.toLowerCase(), ...(code ? { exitCode: Number(code[1]) } : {}), ...(typeof m.output_file === 'string' && m.output_file ? { outputFile: m.output_file } : {}) })
        }
      } catch {
        // Never breaks the stream.
      }
    },
    results: () => seen,
    clear: () => seen.clear()
  }
}

/** The one the app uses (fed by computerQueue.ts queueSdkMessage, read by the merge gate and the done gate). */
export const backgroundEnds = createBackgroundEnds()

/** The transcript's endings plus the live ones (the transcript's win: it has the final word once written). */
export function withLiveEnds(fromTranscript: ReadonlyMap<string, BackgroundResult>, live: ReadonlyMap<string, BackgroundResult> = backgroundEnds.results()): Map<string, BackgroundResult> {
  const out = new Map(live)
  for (const [k, v] of fromTranscript) out.set(k, v)
  return out
}
