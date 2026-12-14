// "What's in this update" (rules: src/shared/updateSummary.ts; git:
// updateSummaryCore.ts). For the Restart & update dialog, Settings › Updates,
// EVANI AI's confirmation and the "Updated to …" notice after the restart.
//
//   quickUpdateSummaryView()  the plain list straight away (no call): the cached
//                         bullets, else the commit titles marked `pending`.
//   getUpdateSummary()    the bullets for the running build → the folder now:
//                         one cheap call (Haiku, no tools, structured output),
//                         cached by (running fingerprint, current fingerprint),
//                         so reopening the dialog is instant. A failed or slow
//                         call gives the raw commit subjects. Every step has a
//                         time limit (updateSummaryFlowCore.ts). Plus a live warning
//                         when an agent in Evani.App's own project is working.
//   quickUpdateSummary()  no call: the cached bullets, else the fallback (EVANI AI).
//   installedSummary()    the bullets for the update that just happened: kept
//                         just before the updater starts (beforeUpdate hook).

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import {
  SUMMARY_JSON_SCHEMA,
  SUMMARY_SYSTEM,
  cacheKey,
  fallbackBullets,
  hasChanges,
  inProgressWarning,
  type InProgressWork,
  type UpdateSummary,
  type UpdateSummaryView
} from '../shared/updateSummary'
import type { UpdateResult } from '../shared/types'
import { addDetails, gatherChanges } from './updateSummaryCore'
import { createSummaryFlow, shareInFlight, withLimit, type FlowResult, type SummaryFacts } from './updateSummaryFlowCore'
import { runningBuild, updateFingerprints } from './updatePending'
import { claudeRunsThroughShell } from './claude'
import { runModel } from './runModel'
import { getActivity } from './activity'
import * as chat from './chat'
import { getState } from './store'
import { isVibeDeckFolder } from './update'
import { updateSourceDir } from './shellSelfBuild'
import { claimedFiles, listPendingWork } from './pendingWork'
import { pendingTitles } from '../shared/pendingWork'
import { shipView } from './pcSyncShipState'

const MODEL = 'haiku'
const TIMEOUT_MS = 60_000
const CACHE_SIZE = 20

// The folder Evani.App is built from (in the Rust app built from this repo, that repo).
const appDir = () => updateSourceDir()
const updateDir = () => path.join(app.getPath('userData'), 'update')
const cacheFile = () => path.join(updateDir(), 'summary-cache.json')
const snapshotFile = () => path.join(updateDir(), 'installing-summary.json')

interface CacheEntry {
  running: string | null
  current: string | null
  summary: UpdateSummary
}

let cache: CacheEntry[] | null = null

function loadCache(): CacheEntry[] {
  if (!cache) {
    try {
      const saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'))
      cache = Array.isArray(saved) ? saved : []
    } catch {
      cache = []
    }
  }
  return cache!
}

function remember(entry: CacheEntry): void {
  cache = [entry, ...loadCache().filter((e) => e.summary.key !== entry.summary.key)].slice(0, CACHE_SIZE)
  try {
    fs.mkdirSync(updateDir(), { recursive: true })
    fs.writeFileSync(cacheFile(), JSON.stringify(cache, null, 2))
  } catch {
    // Kept in memory; made again next start.
  }
}

const cached = (key: string) => loadCache().find((e) => e.summary.key === key)?.summary

// Workers busy in Evani.App's own project (whose orchestrator is running).
export function vibeDeckWorkInProgress(): InProgressWork[] {
  const work: InProgressWork[] = []
  for (const p of getState().projects) {
    if (!isVibeDeckFolder(p.path) || !chat.chatStatus(p.id).connected) continue
    for (const r of getActivity(p.id).runs) if (!r.endedAt) work.push({ task: r.task, worker: r.worker })
  }
  return work
}

// The live part of the view (the dialog checks it every few seconds).
export function workInProgressView(): Pick<UpdateSummaryView, 'inProgress' | 'warning' | 'finished' | 'github'> {
  const inProgress = vibeDeckWorkInProgress()
  return { inProgress, warning: inProgressWarning(inProgress), finished: finishedTitles(), github: shipView() }
}

// Settings for the call: no extended thinking (a file: cmd.exe mangles inline JSON).
function callSettings(): string {
  const file = path.join(updateDir(), 'summary-settings.json')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(updateDir(), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ alwaysThinkingEnabled: false }))
  }
  return file
}

function ask(prompt: string, signal?: AbortSignal): Promise<string> {
  const args = [
    '-p',
    '--safe-mode',
    '--model',
    MODEL,
    '--settings',
    callSettings(),
    '--system-prompt',
    SUMMARY_SYSTEM,
    '--tools',
    '',
    '--no-session-persistence',
    '--output-format',
    'json',
    // Structured output only when claude runs directly: cmd.exe mangles the inline schema.
    ...(claudeRunsThroughShell() ? [] : ['--json-schema', JSON.stringify(SUMMARY_JSON_SCHEMA)])
  ]
  // Runs in Evani.App's folder, so as its project's Claude account (runClaude → accountForFolder),
  // or on a ChatGPT sign-in when there's no Claude account (runModel.ts).
  // Part of the update itself: it goes even while Evani.App is pausing for it.
  return runModel({ kind: 'Update summary', args, cwd: appDir(), timeoutMs: TIMEOUT_MS, input: prompt, duringPause: true, ...(signal ? { signal } : {}) })
}

// The finished work waiting to go in: the same list as the chat's "still waiting for Restart & update" line.
export const finishedTitles = (): string[] => pendingTitles(listPendingWork())

// The plain list waits at most this long for the fingerprints (hashing every build file, about a
// second on a quiet PC): without them it still lists the commits, just not from the cache.
const QUICK_FINGERPRINT_MS = 1_500

// The commits and changed files (two git calls), read once for the plain list and the summary when both ask together.
const readChanges = shareInFlight((signal) => {
  // The titles describe what those tasks changed, so only the leftover file changes (after the
  // running build was made, and no finished or running task's) are described as "other".
  const claimed = claimedFiles()
  const build = runningBuild()
  const since = Date.parse(build?.builtAt ?? '')
  return gatherChanges(appDir(), build?.commit ?? null, { since: Number.isFinite(since) ? since : null, skip: (p) => claimed.has(p.toLowerCase()), light: true, signal })
})

// `quick`: only what the plain list needs (no diff excerpt), and the fingerprints only if they come quickly.
// `signal`: aborted at the step's time limit, which stops its git reads (updateSummaryFlowCore.ts).
async function facts(quick = false, signal?: AbortSignal): Promise<SummaryFacts> {
  const prints = quick
    ? withLimit(updateFingerprints(), QUICK_FINGERPRINT_MS, 'slow').catch(() => ({ running: null, current: null }))
    : updateFingerprints()
  const [{ running, current }, light] = await Promise.all([prints, readChanges(signal)])
  const changes = quick ? light : await addDetails(appDir(), light, signal)
  return { running, current, changes, key: cacheKey(running, current, changes), finished: finishedTitles() }
}

const flow = createSummaryFlow({
  facts,
  ask,
  cached,
  remember: (f, summary) => remember({ running: f.running, current: f.current, summary })
})

function toView(r: FlowResult): UpdateSummaryView {
  const inProgress = vibeDeckWorkInProgress()
  return { summary: r.summary, finished: r.finished, inProgress, warning: inProgressWarning(inProgress), github: shipView(), ...(r.pending ? { pending: true } : {}) }
}

// The plain list straight away (no model call): the panel shows it while the summary is written.
export async function quickUpdateSummaryView(): Promise<UpdateSummaryView> {
  return toView(await flow.quick())
}

// The plain-words summary (or the commit titles when it can't be made in time). `retry`: the
// panel's Retry, which starts a call again even if one just failed.
export async function getUpdateSummary(opts: { retry?: boolean } = {}): Promise<UpdateSummaryView> {
  return toView(await flow.full({ retry: !!opts?.retry }))
}

// No call: what's cached, else the raw commit subjects.
export async function quickUpdateSummary(): Promise<UpdateSummary> {
  const f = await facts()
  const hit = cached(f.key)
  if (hit) return { ...hit, finished: f.finished }
  const base = { key: f.key, commitCount: f.changes.commits.length + f.changes.moreCommits, uncommittedCount: f.changes.uncommitted.length, at: Date.now(), finished: f.finished }
  if (!hasChanges(f.changes)) return { ...base, committed: [], uncommitted: [], source: 'none' }
  return { ...base, ...fallbackBullets(f.changes), source: 'fallback' }
}

// ---- The update that just happened ----

interface Snapshot {
  time: number
  current: string | null
  summary: UpdateSummary
}

// Just before the updater starts (update.ts calls it): keep the bullets for
// the "Updated to …" notice. Cached ones if there are, else the fallback.
export async function snapshotForUpdate(): Promise<void> {
  try {
    const f = await facts()
    const hit = cached(f.key)
    const summary = hit ? { ...hit, finished: f.finished } : await quickUpdateSummary()
    fs.mkdirSync(updateDir(), { recursive: true })
    fs.writeFileSync(snapshotFile(), JSON.stringify({ time: Date.now(), current: f.current, summary } satisfies Snapshot, null, 2))
  } catch (e) {
    console.error(`[update] couldn't keep the update summary: ${(e as Error).message}`)
  }
}

// The bullets for a successful update: the cached ones for the tree that was
// built, else what was kept just before the updater started (if it's from just before this update).
export function installedSummary(result: UpdateResult | null): UpdateSummary | null {
  if (!result || result.result !== 'success') return null
  const fp = result.build?.fingerprint
  if (fp) {
    const hit = loadCache().find((e) => e.current === fp && e.summary.source === 'ai')
    if (hit) return hit.summary
  }
  try {
    const snap = JSON.parse(fs.readFileSync(snapshotFile(), 'utf8')) as Snapshot
    const doneAt = Date.parse(result.time)
    if (fp && snap.current === fp) return snap.summary
    if (Number.isFinite(doneAt) && snap.time <= doneAt && doneAt - snap.time < 60 * 60_000) return snap.summary
  } catch {
    // None kept.
  }
  return null
}
