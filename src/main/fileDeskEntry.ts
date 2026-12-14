// Where the step hooks reach the shared file record (Stage 5b C0, C1): orchestrator.ts (Claude Code's steps),
// codexGuard.ts (OpenAI helpers' steps), codexOrchestratorTools.ts (the OpenAI orchestrator's tool results) and
// workerAccount.ts (helpers in a session of their own) call these functions. This module is deliberately tiny: it
// imports only the Electron-free hook core, so loading the step hooks never pulls the app's wiring (fileDesk.ts:
// activity, the job record, the Files tab's watch …) into their import graph. The app wires it at start-up (fileDesk.ts
// setupFileDesk); until then, and after quitting or with the switches off, every function answers {} or null and does
// nothing.

import { createFileDeskHooks, type FileDeskHookDeps } from './fileDeskHookCore'
import type { Project } from '../shared/types'
import { COPY_START_WAIT_MS } from '../shared/fileDesk'
import { confirmedCheckout } from './workspaceCheckoutCore'
import { projectRuleScopeNote } from './projectRuleScope'

let hooks: ReturnType<typeof createFileDeskHooks> | null = null

export function wireFileDesk(deps: FileDeskHookDeps | null): void {
  hooks = deps ? createFileDeskHooks(deps) : null
}

// Claude Code's PreToolUse / PostToolUse / PostToolUseFailure / PermissionDenied (orchestrator.ts). {} — except, with
// files.reserve on (C2), an edit of a file someone else has reserved, which is refused with who has it.
export function fileDeskHook(project: Project, input: any): object | Promise<object> {
  return hooks ? hooks.claude(project, input) : {}
}
// Test instances only (scripts/load-stall-check.mjs): a simulated helper's step reaches the record as a live one does.
if (process.env.VIBEDECK_HEADLESS === '1') (globalThis as Record<string, unknown>).__vibedeckFileDeskTest = { hook: fileDeskHook }

// An OpenAI helper's step through its guard (codexGuard.ts): "allowed" before it runs, "post" after a patch. Always {}.
export function fileDeskCodexHook(project: Project, runId: string, step: any): object {
  return hooks ? hooks.codex(project, runId, step) : {}
}

// C2: the Codex guard's pre-check of an OpenAI helper's step (a patch's files one by one): {}, or with files.reserve
// on, the refusal of an edit of a file someone else has reserved. Never throws.
export function fileDeskCodexCheck(project: Project, runId: string, step: any): object | Promise<object> {
  try {
    return hooks ? hooks.codexCheck(project, runId, step) : {}
  } catch {
    return {}
  }
}

// C2 (S1's wait desk, jobWaits.ts): the file a helper waits for in the shared record, or null.
export function fileWaitOf(project: { id: string; path: string }, runId: string, task?: string | null): import('../shared/jobCore').WaitFor | null {
  return hooks ? hooks.fileWait(project, runId, task) : null
}

// ---- C1: change notes and the start digest (switch files.notices; "shadow": worked out and logged, never given) ----

// The note for a Claude Code step (the "messages in" hook, orchestrator.ts directInput); delivered once the step goes
// ahead (fileNoticeAfter). Null: nothing to say, or not "on".
export function fileNoticeInput(project: Project, input: any): string | null {
  return hooks ? hooks.claudeNotice(project, input) : null
}
// After any Claude Code step: its note counts as delivered (it ran) or not (refused). Always {}.
export function fileNoticeAfter(input: any): object {
  hooks?.claudeAfter(input)
  return {}
}
// An OpenAI helper's step its guard let through (codexGuard.ts revisionContext).
export function fileNoticeCodex(project: Project, runId: string): string | null {
  return hooks ? hooks.codexNotice(project, runId) : null
}
// With an Evani tool's result: the OpenAI orchestrator (its chat steps carry no added context).
export function fileNoticeResult(project: Project, agentId: string): string | null {
  return hooks ? hooks.resultNotice(project, agentId) : null
}
// A helper's start digest (SubagentStart; an own-session or OpenAI helper's first message). Never holds a start up
// for long: the file digest has 1.5 s. Instruction discovery runs alongside it with a separate deadline.
export async function fileDigest(project: Project, agentId: string, o: { engine?: string; brief?: string; resumed?: boolean; inPlaceWhy?: string } = {}): Promise<string | null> {
  const root = o.inPlaceWhy ? project.path : fileCopyFolderOf(project.id, agentId, o.engine) ?? project.path
  const digest = hooks?.digest(project, agentId, o).catch(() => null)
  const [files, scope] = await Promise.all([
    Promise.race([digest, new Promise<null>((r) => setTimeout(() => r(null), 1500).unref?.())]),
    projectRuleScopeNote(root, o.brief ?? '')
  ])
  return [files, scope].filter(Boolean).join('\n\n') || null
}

// ---- C5: copies made by Evani.App (switch files.copies; "shadow": decided and logged, nothing made) ----

// Shadow and off continue to run in place. Once isolation is active a timeout,
// an unavailable desk, or an unexpected failure must hold a writer.
export async function fileCopyFor(project: Project, agentId: string, o: { engine?: string; task?: string | null; job?: string | null; title?: string | null; waitMs?: number } = {}): ReturnType<NonNullable<typeof hooks>['copyFor']> {
  if (!hooks) return null
  const h = hooks
  const required = h.requiresCopy()
  const unavailable = { inPlace: 'Evani could not verify an isolated checkout for this task.', workspaceBlocked: true as const }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), o.waitMs ?? COPY_START_WAIT_MS)
      timer.unref?.()
    })
    const copy = await Promise.race([h.copyFor(project, agentId, o), timeout])
    if (required && (!copy || ('folder' in copy && !await confirmedCheckout(copy.folder, copy)))) return unavailable
    return copy
  } catch {
    return required ? unavailable : null
  } finally {
    clearTimeout(timer)
  }
}
// Explicitly routed writers also require an active desk, including after a restart.
export async function requiredFileCopy(project: Project, agentId: string, engine?: string, expected?: { folder: string; branch: string }) {
  if (!hooks?.requiresCopy()) return null
  if (expected && !await confirmedCheckout(fileCopyFolderOf(project.id, agentId, engine) ?? '', expected)) return null
  const copy = await fileCopyFor(project, agentId, { engine })
  if (!copy || 'inPlace' in copy) return copy
  if (expected && (copy.made || copy.folder !== expected.folder || copy.branch !== expected.branch)) return null
  return copy
}
// The folder of a helper's copy, for the folder lock (activity.ts) and its tools; null when it has none.
export function fileCopyFolderOf(projectId: string, agentId: unknown, engine?: string): string | null {
  return hooks && typeof agentId === 'string' && agentId ? hooks.copyFolderOf({ id: projectId }, agentId, engine) : null
}
// Is a path inside a copy made by Evani.App (the edit-outside-the-project card leaves it to the folder lock)?
export function fileInCopy(abs: string): boolean {
  return hooks ? hooks.inCopy(abs) : false
}
