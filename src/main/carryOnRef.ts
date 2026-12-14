// Carry on by reference (ORCH-31, src/shared/carryOnRef.ts): where the stored continue text is looked up.
// workerResume.ts registers its hand-over store here (worker-resume.json, or rebuilt from the old helper's
// transcript); every place that reads a start's prompt (the start guard and its bookkeeping in workerAccount.ts,
// activity.ts, the one prompt rewrite in conceptReview.ts, run_worker) expands the reference through this file,
// so a reference passes exactly the checks a typed carry-on passes. Light on purpose: no heavy imports.

import { expandCarryOnRef } from '../shared/carryOnRef'

export interface CarryOnStore {
  // The fresh worker's full brief for a helper that handed over (its plan note included), or null.
  text(projectId: string, runId: string): string | null
  // Keep a hand-over's brief (before its notice goes out); true once it is on disk.
  keep(projectId: string, runId: string, prompt: string): boolean
}

let store: CarryOnStore | null = null
export function setCarryOnStore(s: CarryOnStore | null): void {
  store = s
}

export function storedCarryOnText(projectId: string, runId: string): string | null {
  try {
    return store?.text(projectId, runId) ?? null
  } catch {
    return null
  }
}

export function keepCarryOnText(projectId: string, runId: string, prompt: string): boolean {
  try {
    return !!store?.keep(projectId, runId, prompt)
  } catch {
    return false
  }
}

// A start's arguments with a reference expanded: the same object when its prompt is no reference.
export function expandStartInput<T>(projectId: string, toolInput: T): { input: T } | { error: string } {
  const prompt = (toolInput as { prompt?: unknown } | null | undefined)?.prompt
  if (typeof prompt !== 'string' || (toolInput as { resume?: unknown }).resume) return { input: toolInput }
  const r = expandCarryOnRef(prompt, (id) => storedCarryOnText(projectId, id))
  if (!r) return { input: toolInput }
  if ('error' in r) return { error: r.error }
  return { input: { ...(toolInput as object), prompt: r.prompt } as T }
}

const LAUNCHES = /^(?:Agent|Task|mcp__vibedeck__run_worker(?:_on_account)?)$/

// A PreToolUse hook's input with its start's reference expanded (tool_input replaced; the rest kept).
export function expandHookInput<T extends { tool_name?: unknown; tool_input?: unknown }>(projectId: string, input: T): { input: T } | { error: string } {
  if (!input || !LAUNCHES.test(String(input.tool_name ?? '')) || !input.tool_input) return { input }
  const r = expandStartInput(projectId, input.tool_input)
  if ('error' in r) return r
  return r.input === input.tool_input ? { input } : { input: { ...input, tool_input: r.input } }
}
