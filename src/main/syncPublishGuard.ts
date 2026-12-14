// Before a publish or push step in a project synced with other PCs (Sync with…), both PCs' git are brought onto the
// same version first (SAFE-42; docs/sync-with.md section 11). A PreToolUse hook in every session (procOwner.ts):
//   - only a step that publishes live (src/shared/bypassGate.ts gateOf: publish-live) or pushes (src/shared/pushGuard.ts
//     pushStepOf) in a project that is synced now; every other step, and every project that isn't synced, is left
//     exactly as before (no git, no wait);
//   - the engine asks every synced PC afresh and brings in its saved work when that is safe (syncGitStepCore.ts
//     beforePublish). In step: the step goes on to its own gates (cards, Bypass, CEO mode) as before. Anything else:
//     the step is refused with the engine's plain reason, which tells the job what to do (commit first, resolve a
//     clash keeping both sides, build and check again after work came in, turn the other PC on).
// It only ever refuses; it never allows a step another check holds. Electron-free (tests/syncPublishGuard.test.mjs).

import { gateOf } from '../shared/bypassGate'
import { pushStepOf } from '../shared/pushGuard'

export interface SyncPublishCheck {
  synced(projectId: string): boolean
  before(projectId: string): Promise<{ ok: true; note: string } | { ok: false; reason: string }>
}

let check: SyncPublishCheck | null = null
export function setSyncPublishCheck(c: SyncPublishCheck | null): void {
  check = c
}

// The longest a publish step waits for the other PCs (each gets ANSWER_MS; this covers the merge and fetch too).
export const PUBLISH_CHECK_MS = 4 * 60_000
const TIMEOUT_REASON = 'Evani.App (Sync with…): this project is synced with another PC, and checking that both PCs are on the same saved version took too long just now. Nothing was changed. Publish again in a minute.'

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } })

/** Whether one tool call publishes something live or pushes (the steps that must find both PCs in step first). */
export function publishesOrPushes(tool: string, input: unknown, projectPath = ''): boolean {
  try {
    if (gateOf(tool, input, projectPath).kind === 'publish-live') return true
  } catch {}
  try {
    return !!pushStepOf(tool, input)
  } catch {
    return false
  }
}

/** The hook's answer for one step: {} (go on to the other checks) or a refusal with the plain reason. */
export async function syncPublishAnswer(projectId: string | null | undefined, input: any, projectPath?: string, c: SyncPublishCheck | null = check, waitMs = PUBLISH_CHECK_MS): Promise<Record<string, unknown>> {
  if (input?.hook_event_name !== 'PreToolUse' || !projectId || !c) return {}
  let synced = false
  try {
    synced = c.synced(projectId)
  } catch {}
  if (!synced) return {}
  if (!publishesOrPushes(String(input?.tool_name ?? ''), input?.tool_input, projectPath ?? '')) return {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<{ ok: false; reason: string }>((r) => {
    timer = setTimeout(() => r({ ok: false, reason: TIMEOUT_REASON }), waitMs)
    timer.unref?.()
  })
  try {
    const r = await Promise.race([c.before(projectId), late])
    return r.ok ? {} : deny(r.reason)
  } catch (e) {
    return deny(`Evani.App (Sync with…): this project is synced with another PC, and checking that both are on the same saved version failed (${String((e as Error)?.message ?? e).slice(0, 120)}). Nothing was changed. Publish again in a minute.`)
  } finally {
    clearTimeout(timer)
  }
}

type Matcher = { hooks: ((input: any, toolUseId?: string, o?: unknown) => Promise<any>)[]; timeout?: number }
const MARK = Symbol.for('evani.syncPublishGuard')

/** Add the check to a session's PreToolUse hooks, once (procOwner.ts, every Claude Code session). */
export function withSyncPublishGuard<T extends { hooks?: Record<string, unknown> }>(options: T, meta: { projectId?: string | null; project?: string | null }): T {
  const hooks = (options.hooks ?? {}) as Record<string, unknown>
  const pre = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  if (pre.some((m) => !!m && (m as Record<symbol, unknown>)[MARK] === true)) return options
  const matcher: Matcher = Object.assign(
    {
      // Seconds: the check waits for the other PCs, so it gets longer than a hook's usual minute.
      timeout: Math.ceil(PUBLISH_CHECK_MS / 1000) + 60,
      hooks: [async (input: any) => syncPublishAnswer(meta.projectId, input, meta.project ?? undefined)]
    },
    { [MARK]: true }
  )
  options.hooks = { ...hooks, PreToolUse: [...pre, matcher] }
  return options
}
