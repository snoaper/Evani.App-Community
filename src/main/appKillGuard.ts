// PreToolUse hook on every orchestrator and web chat (orchestrator.ts, webChats.ts; workers and
// subagents run under the same hooks): refuses a Bash or PowerShell step that stops processes by a
// shared name (node, python, claude, chrome, ...) or stops Evani.App's own processes by PID, also
// inside a script file the step runs (a light look: at most SCRIPT_SCAN_MAX_BYTES of each). Such a
// step closed Evani.App on 2026-10-15 (rules and the story in src/shared/appKillBlock.ts).
import fs from 'node:fs'
import path from 'node:path'
import { appKillDenial, SCRIPT_SCAN_MAX_BYTES } from '../shared/appKillBlock'
import { shellPid } from './shellSelfBuild'
import { linkedDepsReason } from './linkedDepsGuard'

// A script's text, relative to the step's folder; null when it isn't a readable file.
export function scriptReader(cwd: string | undefined): (file: string) => string | null {
  return (file) => {
    try {
      const full = path.isAbsolute(file) || !cwd ? file : path.resolve(cwd, file)
      const st = fs.statSync(full)
      if (!st.isFile()) return null
      if (st.size <= SCRIPT_SCAN_MAX_BYTES) return fs.readFileSync(full, 'utf8')
      const fd = fs.openSync(full, 'r')
      try {
        const buf = Buffer.alloc(SCRIPT_SCAN_MAX_BYTES)
        const n = fs.readSync(fd, buf, 0, SCRIPT_SCAN_MAX_BYTES, 0)
        return buf.subarray(0, n).toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return null
    }
  }
}

export function appKillHook(input: any): object {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  try {
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : undefined
    // ... and a recursive delete that would run through a link into a dependency folder (SAFE-48, linkedDepsGuard.ts).
    const reason = appKillDenial(String(input.tool_name ?? ''), input.tool_input, [process.pid, shellPid()], scriptReader(cwd)) ?? linkedDepsReason(input)
    return reason ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } : {}
  } catch {
    return {}
  }
}
