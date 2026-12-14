// Restart & update's last check: after every session is closed by the pause
// (pause.ts: no step running, the tool gate refusing new ones) and right before
// the updater starts and Evani.App closes, does the folder still build?
//
// The pre-flight before asking (updatePreflightCore.ts) runs while everything
// keeps working, so a worker can still be part-way through a multi-file edit by
// the time the pause stops it (on 2026-10-15 a half-rewritten src/shared/qqLoop.ts
// broke the build: `"qqActive" is not exported`). This one runs when nothing can
// change the folder any more:
//
//   1. Quiet: the build's source files (their sizes and times) must stay the same
//      for QUIET_MS; something still writing them (a step cut off by the pause that
//      is still running) is waited for, up to MAX_WAIT_MS.
//   2. The checks, side by side: the type check (tsc --noEmit, about 7 s) and the
//      import check (scripts/import-check.mjs: every import names something its
//      module exports, as the build's bundler requires; well under a second).
//   3. Unchanged: the files must be as they were when the checks began; if not,
//      wait for quiet and check once more.
//
// Fails on: an import that doesn't resolve (the build would fail for sure), a type
// error (unless you chose "Update anyway", which lets type errors through), or
// files that keep changing. A check that can't run at all doesn't block (the
// updater's build and rollback stay the safety net), and is logged.
//
// Pure: no Electron, no processes (tests/updateFinalCheck.test.mjs). updateFinalCheck.ts wires it.

import type { PreflightResult } from './updatePreflightCore'
import { errorLines } from './updatePreflightCore'

export const QUIET_MS = 1500
export const MAX_WAIT_MS = 20_000
export const POLL_MS = 250

export interface ImportProblem {
  file: string
  line: number
  text: string
}

export interface ImportResult {
  status: 'pass' | 'fail' | 'unknown'
  ms: number
  errors: ImportProblem[]
  detail?: string // why it is 'unknown'
}

export interface FinalCheckDeps {
  snapshot(): string // the build's source files as they are now (any stable fingerprint)
  sleep(ms: number): Promise<void>
  now(): number
  typecheck(): Promise<PreflightResult>
  imports(): Promise<ImportResult>
  strictTypes: boolean // type errors block (false: the user chose "Update anyway")
  quietMs?: number
  maxWaitMs?: number
  pollMs?: number
}

export interface FinalCheckResult {
  ok: boolean
  ms: number // the whole check, waiting included
  waitedMs: number // waiting for the files to settle
  why?: 'imports' | 'types' | 'busy'
  error?: string // what failed, in lines (file:line: message)
  typecheck?: PreflightResult
  imports?: ImportResult
  notes: string[] // checks that couldn't run, type errors let through
}

// Wait until the files stop changing. Returns the quiet snapshot, or null if they never did.
async function waitQuiet(d: FinalCheckDeps, deadline: number): Promise<string | null> {
  const quietMs = d.quietMs ?? QUIET_MS
  const pollMs = d.pollMs ?? POLL_MS
  let last = d.snapshot()
  let since = d.now()
  while (d.now() - since < quietMs) {
    if (d.now() >= deadline) return null
    await d.sleep(pollMs)
    const now = d.snapshot()
    if (now !== last) {
      last = now
      since = d.now()
    }
  }
  return last
}

export function importLines(errors: readonly ImportProblem[], max = 12): string {
  const lines = errors.slice(0, max).map((e) => `${e.file || '(unknown file)'}${e.line ? `:${e.line}` : ''}: ${e.text}`)
  if (errors.length > max) lines.push(`… and ${errors.length - max} more`)
  return lines.join('\n')
}

export async function runFinalCheck(d: FinalCheckDeps): Promise<FinalCheckResult> {
  const t0 = d.now()
  const deadline = t0 + (d.maxWaitMs ?? MAX_WAIT_MS)
  let waitedMs = 0
  const busy = (): FinalCheckResult => ({
    ok: false,
    ms: d.now() - t0,
    waitedMs,
    why: 'busy',
    error: `Files in the folder kept changing for ${Math.round((d.maxWaitMs ?? MAX_WAIT_MS) / 1000)} s after all work was paused (something is still writing them), so the folder couldn't be checked.`,
    notes: []
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    const w0 = d.now()
    const quiet = await waitQuiet(d, attempt === 0 ? deadline : Math.max(deadline, d.now() + (d.quietMs ?? QUIET_MS) * 2))
    waitedMs += d.now() - w0
    if (quiet === null) return busy()
    const [types, imports] = await Promise.all([
      d.typecheck().catch((e): PreflightResult => ({ status: 'unknown', ms: 0, errors: [], files: [], detail: (e as Error).message })),
      d.imports().catch((e): ImportResult => ({ status: 'unknown', ms: 0, errors: [], detail: (e as Error).message }))
    ])
    // Changed while being checked: what was checked isn't what would be built.
    if (d.snapshot() !== quiet) continue
    const notes: string[] = []
    if (imports.status === 'unknown') notes.push(`The import check couldn't run (${imports.detail ?? 'no reason given'}).`)
    if (types.status === 'unknown') notes.push(`The type check couldn't run (${types.detail ?? 'no reason given'}).`)
    const base = { ms: d.now() - t0, waitedMs, typecheck: types, imports, notes }
    if (imports.status === 'fail') {
      const parts = [`The build would fail: ${imports.errors.length === 1 ? 'an import names' : `${imports.errors.length} imports name`} something that isn't there.`, importLines(imports.errors)]
      if (types.status === 'fail') parts.push(`The type check fails too:\n${errorLines(types.errors)}`)
      return { ...base, ok: false, why: 'imports', error: parts.join('\n') }
    }
    if (types.status === 'fail') {
      if (d.strictTypes) return { ...base, ok: false, why: 'types', error: `The type check (tsc --noEmit) fails:\n${errorLines(types.errors)}` }
      notes.push(`The type check fails (${types.errors.length} error${types.errors.length === 1 ? '' : 's'}), let through because you chose Update anyway.`)
    }
    return { ...base, ok: true }
  }
  return busy()
}

// The error report for a check that failed (markdown, in update-reports/).
export function finalCheckReport(r: FinalCheckResult, o: { id: string; time: Date; repo: string }): string {
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  return [
    '# Evani.App update on hold: the folder does not build',
    '',
    `- **Update:** ${o.id}`,
    `- **When:** ${o.time.toISOString()}`,
    `- **Folder:** ${o.repo}`,
    `- **What happened:** all work was paused for Restart & update; the last check, right before Evani.App would close, failed, so Evani.App did not close and nothing was built or installed.`,
    `- **Check:** ${secs(r.ms)} (of which ${secs(r.waitedMs)} waiting for files to stop changing); type check ${r.typecheck?.status ?? 'not run'}${r.typecheck ? ` in ${secs(r.typecheck.ms)}` : ''}, import check ${r.imports?.status ?? 'not run'}${r.imports ? ` in ${secs(r.imports.ms)}` : ''}.`,
    '',
    'All work stays paused. The orchestrator of this project was asked to fix it and call Restart & update again; work resumes after the update succeeds, or when you choose "Resume work anyway".',
    '',
    '## What failed',
    '',
    '```',
    r.error ?? '(no detail)',
    '```',
    ...(r.notes.length ? ['', '## Notes', '', ...r.notes.map((n) => `- ${n}`)] : []),
    ''
  ].join('\n')
}
