// MCP tab: which servers get the "Ask Claude to fix" button. Pure, so the
// window and the tests share it.

// Failed or disconnected: a ✗/× line, or words like "failed" or "disconnected".
// Connected (✓), "needs authentication" and other states get no button.
export function needsFix(status: string): boolean {
  const s = status.trim()
  if (/^[✓✔√]/u.test(s)) return false
  if (/^[✗✘×]/u.test(s)) return true
  return /\b(fail(ed|ure)?|disconnected|error)\b/i.test(s)
}
