// The Claude Agent SDK prints "[CLAUDE_SDK_CAN_USE_TOOL_SHADOWED] canUseTool will not be invoked …" once for every
// session it starts (2,352 lines in the log by 2026-10-26). It is true and meant: Evani.App lists its own tools as
// allowed (orchestrator.ts allowedTools), and on Bypass the SDK approves every step before canUseTool is asked. The
// rules that must hold on Bypass don't run through canUseTool: they are PreToolUse hooks (chat.ts: publishing and
// payment still ask; orchestrator.ts and webChats.ts: browser, kill and journal guards), and the SDK's own advice
// for that case is "use a PreToolUse hook". So the line is noise that buries real warnings; this drops just that code.
// Electron-free: tests/sdkWarnings.test.mjs.

export const MUTED_SDK_WARNING_CODES: readonly string[] = ['CLAUDE_SDK_CAN_USE_TOOL_SHADOWED']

type EmitWarning = (warning: string | Error, ...rest: unknown[]) => void

// The warning's code, from either call shape: emitWarning(msg, { code }) or emitWarning(msg, type, code).
export function warningCode(rest: readonly unknown[]): string {
  const [a, b] = rest
  if (a && typeof a === 'object' && typeof (a as { code?: unknown }).code === 'string') return (a as { code: string }).code
  return typeof b === 'string' ? b : ''
}

// Wraps `target.emitWarning` once (a second call does nothing); every other warning goes through unchanged.
export function muteKnownSdkWarnings(target: { emitWarning: EmitWarning }, muted: readonly string[] = MUTED_SDK_WARNING_CODES): void {
  const marked = target.emitWarning as EmitWarning & { evaniMuted?: boolean }
  if (marked.evaniMuted) return
  const original = target.emitWarning.bind(target) as EmitWarning
  const wrapped: EmitWarning & { evaniMuted?: boolean } = (warning, ...rest) => {
    const code = (warning instanceof Error ? (warning as Error & { code?: string }).code : '') || warningCode(rest)
    if (code && muted.includes(code)) return
    original(warning, ...rest)
  }
  wrapped.evaniMuted = true
  target.emitWarning = wrapped
}

muteKnownSdkWarnings(process as unknown as { emitWarning: EmitWarning })
